// Golden test for the map search box. Runs in builds without packs too (copies the masters of a synthetic pack and looks them up).
// - reading coordinates (ParseCoordinateQuery): decimal degrees, with direction, degrees-minutes-seconds, full-width; unreadable or out of range; postal codes and street numbers are not coordinates
// - master name search (SearchMasterPlaces): full name (ancestors joined), own name, prefix match for 1-2 characters, substring match from 3 characters,
//   LIKE special characters taken literally, only versions valid today, locale fallback, count limit
// - GET /geocode/search: returns coordinates only; master names; works without reference data (default); input checks (empty, too long, center); no-store
//
//   cd api && npx tsx test/golden/geocode_search.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; npm run golden:bootstrap done). Data files are written to a temp directory.

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, packGoldenPath, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
// Reading (kana), north/east latitude/longitude and degrees-minutes-seconds parsing are supplied by the language pack (ja_jp), so builds with packs compare against the pack's golden file.
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "geocode_search.golden.json"))
const result: Record<string, unknown> = {}

setupConfig({})

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)

const registry = await import("kazamap-shared/plugin/registry")
const { ParseCoordinateQuery } = await import("kazamap-shared/helpers/coordinate_query")
const { IsReadingQuery, SearchReadingKey } = await import("kazamap-shared/helpers/search_reading")
const { SyncRegionMasters, SearchMasterPlaces } = await import("../../src/manager/region_masters")
const { Services } = await import("@src/service/index")
// Name search is currently switched off (future feature). The implementation is guarded by this golden test, so it is enabled here only.
const { SetNameSearchEnabled } = await import("../../src/manager/geocode_search")
SetNameSearchEnabled(true)
const { Client, RollbackAndRelease, Close } = await import("kazamap-shared/helpers/db")

// ------------------------------------------------------------------ reading coordinates

const COORDS = [
    "35.68, 139.76", "35.68 139.76", "35.68,139.76", "35.68/139.76", "139.76,35.68", "-33.87, 151.21", "35.68,-139.76", "０.５，１３９．７６",
    "35.68N 139.76E", "N35.68 E139.76", "E139.76 N35.68", "35.68S 139.76W", "北緯35.68 東経139.76", "35 N 139 E",
    "35°41'12\"N 139°46'E", "35°41′12″N 139°46′E", "N35 41 12 E139 45 0", "35度41分12秒 139度46分", "35.5°, 139.5°",
    // unreadable, out of range, address-like
    "91 200", "35.68", "35,139,5", "35.68N 139.76N", "35°61'N 139°E", "東京都新宿区", "1-2-3", "100-0001", "100 0001 1", "abc", "",
]
result.coordinates = Object.fromEntries(COORDS.map(s => [s, ParseCoordinateQuery(s)]))

// Reading normalization (shared/helpers/search_reading.ts; Japanese readings are supplied by the ja_jp pack): full-width katakana, small kana become large kana, long vowel mark kept, no spaces
const KANAS = ["しんじゅく", "シンジュク", "ｼﾝｼﾞｭｸ", "いっちょうめ", "ラーメン", "ﾗｰﾒﾝ", "ちがさき ", "茅ヶ崎", "トウキョウ ト", "Tokyo", "ＴＯＫＹＯ"]
result.kana_keys = Object.fromEntries(KANAS.map(s => [s, { key: SearchReadingKey(s), kana: IsReadingQuery(s) }]))

// ------------------------------------------------------------------ masters (synthetic 3 levels; ja_JP and en_US)

const label = (s: string) => ({ en_US: s })
const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-gsearch-"))
const masterDef = {
    id: "zs.area", label: label("area"), levels: [{ id: "pref", label: label("pref") }, { id: "city", label: label("city") }, { id: "ward", label: label("ward") }],
    file: "data/masters/area.jsonl", source: { name: label("golden"), license: "CC BY 4.0", attribution: "golden", asOf: "2024-01-31" },
    nameJoin: { ja_JP: { separator: "", order: "top_down" }, en_US: { separator: ", ", order: "bottom_up" } },
    // Children are listed in code order (same as jp.area; MasterDef.childOrder)
    childOrder: "code",
}
const rows = [
    { level: "pref", code: "13", name: { ja_JP: "東京都", en_US: "Tokyo" }, extra: { kana: "とうきょうと" }, point: [139.69, 35.69], bbox: [138.9, 35.5, 139.9, 35.9] },
    { level: "pref", code: "34", name: { ja_JP: "広島県", en_US: "Hiroshima" }, extra: { kana: "ひろしまけん" }, point: [132.46, 34.4] },
    { level: "city", code: "13104", parent: "13", name: { ja_JP: "新宿区", en_US: "Shinjuku-ku" }, extra: { kana: "しんじゅくく" }, point: [139.7, 35.69], bbox: [139.68, 35.67, 139.74, 35.72] },
    { level: "city", code: "13206", parent: "13", name: { ja_JP: "府中市", en_US: "Fuchu-shi" }, extra: { kana: "ふちゅうし" }, point: [139.48, 35.67] },
    { level: "city", code: "34208", parent: "34", name: { ja_JP: "府中市", en_US: "Fuchu-shi" }, extra: { kana: "ふちゅうし" }, point: [133.24, 34.57] },
    { level: "city", code: "34100", parent: "34", name: { ja_JP: "広島市", en_US: "Hiroshima-shi" }, extra: { kana: "ひろしまし" }, point: [132.46, 34.39] },
    { level: "ward", code: "34101", parent: "34100", name: { ja_JP: "中区" }, extra: { kana: "なかく" }, point: [132.45, 34.39] },
    // row without a point (cannot be looked up), retired city (not valid today), special characters
    { level: "city", code: "13999", parent: "13", name: { ja_JP: "点なし市" } },
    { level: "city", code: "13998", parent: "13", name: { ja_JP: "廃止市" }, point: [139.0, 35.0], validTo: "2020-01-01" },
    { level: "city", code: "13997", parent: "13", name: { ja_JP: "100%_市" }, point: [139.1, 35.1] },
    // example of spelling variants (pg_trgm similarity candidates)
    { level: "city", code: "13201", parent: "13", name: { ja_JP: "八王子市" }, point: [139.32, 35.66] },
]
mkdirSync(path.join(dataRoot, "zs/data/masters"), { recursive: true })
writeFileSync(path.join(dataRoot, "zs/data/masters/area.jsonl"), rows.map(r => JSON.stringify(r)).join("\n") + "\n")
// Readings (kana) come from the build's language pack (ja_jp reading), so they are listed in the synthetic pack (absent in builds without packs).
const { PLUGIN_MODULES } = await import("kazamap-shared/plugins.gen")
const load = registry.UsePluginModules([{
    manifest: { id: "zs", apiVersion: 1, version: "0.0.1", name: label("zs"), license: "Apache-2.0", recommended: { locale: "ja_JP" } },
    pack: { masters: [masterDef] }, dir: path.join(dataRoot, "zs"),
}, ...PLUGIN_MODULES.filter(m => (m.pack as { reading?: unknown }).reading)] as never)
result.pack_load_failures = load.failures.map(f => f.error)
result.sync = await SyncRegionMasters().then(r => ({ loaded: r.loaded, failures: r.failures }))

// ------------------------------------------------------------------ SearchMasterPlaces

const client = await Client(true)
const find = async (q: string, locale = "ja_JP", limit = 10) =>
    (await SearchMasterPlaces("zs.area", q, locale, limit, client)).map(p => `${p.label} [${p.level}] ${p.lng},${p.lat}${p.bbox ? ` bbox=${p.bbox.join(",")}` : ""}`)
const names: Record<string, string> = {}
const hadTrgm = ((await su.query(`SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'`)).rowCount ?? 0) > 0
await su.query(`DROP EXTENSION IF EXISTS pg_trgm`)
result.fuzzy_without_trgm = {
    "without the extension, variants are not found (only prefix and substring matches)": await find("八皇子市"),
    "substring match works without the extension": await find("王子市"),
}
await su.query(`CREATE EXTENSION IF NOT EXISTS pg_trgm`)
result.fuzzy_with_trgm = {
    "variants of a short name are not found (trigram has too few 3-character groups)": await find("八皇子市"),
    "spelling variant (only Shinjuku-ku; other wards of the same prefecture do not appear)": await find("東京都新縮区"),
    "matches rank above variants (substring match first)": await find("京都新"),
    "2 characters do not use similarity": await find("八皇"),
    "completely different names do not appear": await find("ほげほげほげ"),
}
result.master_search = {
    "full name": await find("東京都新宿区"),
    "own name (same names are ordered by upper level first, i.e. shorter full name first)": await find("府中市"),
    "substring match (3 or more characters)": await find("京都新"),
    "prefix match (2 characters)": await find("新宿"),
    "prefix match (1 character)": await find("府"),
    "2-character substring match does not appear": await find("宿区"),
    "Hiroshima (prefix match for both prefecture and city)": await find("広島"),
    "ward of a designated city (ancestors are joined)": await find("広島市中区"),
    "ward only": await find("中区"),
    "spaces, full-width characters, upper/lower case": await find(" 　東京都 新宿区 "),
    "English (bottom_up)": await find("Shinjuku-ku, Tokyo", "en_US"),
    "English prefix match": await find("shinjuku", "en_US"),
    "a locale without a name falls back to the one that exists": await find("中区", "en_US"),
    "special characters of LIKE": await find("100%_"),
    "% alone does not match every row": await find("%"),
    "row without a point": await find("点なし"),
    "version not valid today": await find("廃止市"),
    "limit on the number of results": await find("府中", "ja_JP", 1),
    "no match": await find("存在しない町"),
    "empty": await find("  "),
}
void names
// Reading (extra.kana): prefix match with hiragana, katakana, half-width kana and small kana normalized. No match for fewer than 2 characters, kanji mixed in, or rows with a missing reading.
result.master_search_kana = {
    "hiragana (reading of the full name)": await find("とうきょうとしんじゅく"),
    "katakana": await find("トウキョウト"),
    "half-width katakana": await find("ﾄｳｷｮｳﾄ"),
    "own reading (same names: upper level first)": await find("ふちゅうし"),
    "ward of a designated city (ancestor readings are joined)": await find("ひろしまけんひろしましなか"),
    "ward only": await find("なかく"),
    "input in progress": await find("しんじゅ"),
    "small kana become large kana": await find("しんじゆく"),
    "1 character does not appear": await find("し"),
    "mixed kanji matches names only": await find("しん宿"),
    "rows without a reading do not match": await find("はちおうじし"),
    "no substring match": await find("じゅくく"),
}
if (!hadTrgm) { await su.query(`DROP EXTENSION IF EXISTS pg_trgm`) }
result.unknown_master = await SearchMasterPlaces("zz.none", "東京", "ja_JP", 10, client)
await RollbackAndRelease(client)

// ------------------------------------------------------------------ GET /geocode/search

const USER = { uid: TEST_USER_UID, role: "user", pgRole: null as string | null }
const call = async (qs: Record<string, string>, user: unknown = USER) => {
    const def = (Services as any).geocode.get_search as [Function, { role?: string }]
    const res = await def[0]({ path: [], data: {}, queryString: qs }, { headers: {}, userInfo: { user } })
    return { status: res.statusCode ?? 200, cache: res.headers?.["Cache-Control"] ?? null, body: res.body as any }
}
const brief = (r: { status: number, body: any }) => r.status === 200 ? r.body.rows.map((x: any) => `${x.kind}:${x.level}:${x.label}`) : { status: r.status, reason: r.body?.reason }
// Outline of the selected master's region (GET /geocode/outline): GeoJSON type and point count if there is a geometry, otherwise null
const outline = async (qs: Record<string, string>) => {
    const def = (Services as any).geocode.get_outline as [Function, { role?: string }]
    const res = await def[0]({ path: [], data: {}, queryString: qs }, { headers: {}, userInfo: { user: USER } })
    const status = res.statusCode ?? 200
    const g = status === 200 ? res.body.rows?.[0]?.geometry : undefined
    return status === 200 ? { status, cache: res.headers?.["Cache-Control"] ?? null, geometry: g ? { type: g.type, polygons: g.coordinates?.length } : null } : { status, reason: res.body?.reason }
}
result.outline_role = (Services as any).geocode.get_outline[1]
result.outline = {
    "Shinjuku-ku": await outline({ master: "zs.area", level: "city", code: "13104" }),
    "nonexistent code": await outline({ master: "zs.area", level: "city", code: "00000" }),
    "unknown master": await outline({ master: "zz.none", level: "city", code: "13104" }),
    "missing argument": await outline({ master: "zs.area", level: "city" }),
    "too long": await outline({ master: "zs.area", level: "city", code: "9".repeat(65) }),
}
result.service_role = (Services as any).geocode.get_search[1]
result.service = {
    "lat/lng": await call({ q: "35.68, 139.76" }).then(r => ({ status: r.status, cache: r.cache, rows: r.body.rows })),
    "degrees, minutes, seconds": await call({ q: "35°41'12\"N 139°46'E" }).then(r => r.body.rows),
    "an address if it cannot be read as coordinates": await call({ q: "100-0001" }).then(brief),
    "master name (works without reference data)": await call({ q: "東京都新宿区" }).then(r => ({ status: r.status, cache: r.cache, rows: r.body.rows })),
    "all places with the same name": await call({ q: "府中市" }).then(brief),
    "locale": await call({ q: "shinjuku", locale: "en_US" }).then(brief),
    "a malformed locale is ignored": await call({ q: "新宿区", locale: "../x" }).then(brief),
    "no match": await call({ q: "存在しない町" }).then(brief),
    "empty input": await call({ q: "  " }).then(brief),
    "no q": await call({}).then(brief),
    "input too long": await call({ q: "あ".repeat(257) }).then(brief),
    "center": await call({ q: "新宿区", lng: "139.7", lat: "35.69" }).then(brief),
    "center (only one value)": await call({ q: "新宿区", lng: "139.7" }).then(brief),
    "center (not a number)": await call({ q: "新宿区", lng: "x", lat: "1" }).then(brief),
    "center (latitude out of range)": await call({ q: "新宿区", lng: "1", lat: "91" }).then(brief),
}

// Tree (GET /geocode/tree; choosing by drilling down from the top level): top level, children, substring of own name, prefix of reading, input checks
const tree = async (qs: Record<string, string>) => {
    const def = (Services as any).geocode.get_tree as [Function, { role?: string }]
    const res = await def[0]({ path: [], data: {}, queryString: qs }, { headers: {}, userInfo: { user: USER } })
    const status = res.statusCode ?? 200
    return status === 200
        ? { status, cache: res.headers?.["Cache-Control"] ?? null, more: res.body.more, rows: res.body.rows.map((x: any) => `${x.kind}:${x.level}:${x.code}:${x.label}:${x.has_children ? "+" : "-"}`) }
        : { status, reason: res.body?.reason }
}
result.tree_role = (Services as any).geocode.get_tree[1]
result.tree = {
    "top level (prefecture)": await tree({}),
    "under a prefecture (rows without a point and retired rows do not appear)": await tree({ master: "zs.area", code: "13" }),
    "under a city (wards)": await tree({ master: "zs.area", code: "34100" }),
    "nothing under a leaf (ward)": await tree({ master: "zs.area", code: "34101" }),
    "filter by substring of the name": await tree({ master: "zs.area", code: "13", q: "宿" }),
    "filter by prefix of the reading (hiragana)": await tree({ master: "zs.area", code: "13", q: "ふちゅう" }),
    "the top level can be filtered too": await tree({ q: "広島" }),
    "English": await tree({ master: "zs.area", code: "13", locale: "en_US" }),
    "no match": await tree({ master: "zs.area", code: "13", q: "存在しない町" }),
    "code without master": await tree({ code: "13" }),
    "unknown master": await tree({ master: "zz.none", code: "13" }),
    "code too long": await tree({ master: "zs.area", code: "9".repeat(65) }),
}

// If there are details made by "create" (region_master_details), the outline prefers them (the coarsest zoom). A code without them keeps the master's geometry.
const postgisSchema = (await su.query(`SELECT n.nspname FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'`)).rows[0].nspname as string
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_master_details`)
const wkt = (n: number) => `MULTIPOLYGON(((139.68 35.67, 139.74 35.67, 139.74 35.72, ${Array.from({ length: n }, (_, i) => `139.7${i} 35.7${i}`).join(", ")}${n ? "," : ""} 139.68 35.67)))`
for (const [zoom, n] of [[13, 4], [11, 1]] as const) {
    await su.query(`INSERT INTO ${SYSTEM_SCHEMA}.region_master_details (master_id, level, source, code, zoom, geom) VALUES ('zs.area', 'city', 'golden', '13104', $1, ${postgisSchema}.ST_GeomFromText($2, 4326))`, [zoom, wkt(n)])
}
result.outline_detail = {
    "detail geometry (coarsest zoom)": await outline({ master: "zs.area", level: "city", code: "13104" }),
    "a code without detail uses the master geometry": await outline({ master: "zs.area", level: "city", code: "13206" }),
}
const detailGeom = (await (async () => {
    const def = (Services as any).geocode.get_outline as [Function, unknown]
    const res = await def[0]({ path: [], data: {}, queryString: { master: "zs.area", level: "city", code: "13104" } }, { headers: {}, userInfo: { user: USER } })
    return res.body.rows?.[0]?.geometry
})())
result.outline_detail_ring_points = detailGeom?.coordinates?.[0]?.[0]?.length ?? null
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_master_details`)

await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)
await su.end()
await Close()

compareGolden(GOLDEN_PATH, result)
process.exit(0)
