// Golden test for the "create" place search in the search box (town/block and street-number places). Rebuilds the registry with a synthetic pack (the built pack is not used).
// Files are handed over through the endpoint for closed networks, so nothing is fetched from outside.
// - declaration (GeocoderDef.searchPlaces): a function from a geocoder scenario and a row to one place; a malformed declaration fails when the pack loads
// - current state (missing, current, stale = the scenario version), estimated duration and progress
// - row -> one place: rows that are retired, have no coordinates, have a level missing from the declaration, or have a too-long code are skipped; names start from the prefecture (key is NFKC, lower case, no spaces)
// - same version is not fetched again; force fetches again (old rows are deleted and re-inserted); missing files give missing_file (old rows stay); scenarios no longer used are removed
//
//   cd api && npx tsx test/golden/geocode_places.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the geocode_places tables, created by npm run golden:bootstrap). Files are written to a temp directory.

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, packGoldenPath, resetSql, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
// Reading (kana) search is supplied by the language pack (ja_jp reading), so builds with packs compare against the pack's golden file.
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "geocode_places.golden.json"))

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-places-ingest-"))
setupConfig({})

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(resetSql(["golden_gp_r1"]))
const TABLES = ["geocode_places", "geocode_place_versions"].map(t => `${SYSTEM_SCHEMA}.${t}`).join(", ")
await su.query(`TRUNCATE ${TABLES}`)

const registry = await import("kazamap-shared/plugin/registry")
const { GeocodePlaceDeclarations, GeocodePlaceEstimates, GeocodePlaceStatuses, LoadGeocodePlaces } = await import("../../src/manager/geocode_places")
const { BuiltPlaceChildren, BuiltPlacesUnderChecker, GeocodePlaceFiles, SearchBuiltPlaces } = await import("../../src/manager/geocode_places")
const { GeocodePlaceBuildState, GeocodePlaceError, GeocodePlaceStates, StartGeocodePlaceBuild } = await import("../../src/manager/geocode_place_jobs")
const { SearchPlaces, SetNameSearchEnabled } = await import("../../src/manager/geocode_search")
// Name search is currently switched off (future feature). The implementation is guarded by this golden test, so it is enabled here only.
SetNameSearchEnabled(true)
const { Close } = await import("kazamap-shared/helpers/db")

// ------------------------------------------------------------------ synthetic pack

const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-places-"))
const files = mkdtempSync(path.join(tmpdir(), "kazamap-golden-places-files-"))
const label = (s: string) => ({ en_US: s })

// Towns: retired (ablt_date), no coordinates, city row (no machiaza_id), level missing from the declaration (LEVELX), too-long code, full-width alphanumerics
const longId = "9".repeat(70)
const csv = [
    "lg_code,machiaza_id,pref,city,oaza_cho,chome,ablt_date,lon,lat,city_kana,oaza_kana,chome_kana",
    "01100,0001,北海道,札幌市,北一条,,,141.35,43.06,サッポロシ,キタイチジョウ,",
    "01100,0002,北海道,札幌市,南一条,二丁目,,141.36,43.05,サッポロシ,ミナミイチジョウ,ニチョウメ",
    "01100,0003,北海道,札幌市,廃止町,,2020-01-01,141.3,43.0,,,",
    "01100,,北海道,札幌市,,,,141.3,43.0,,,",
    "01100,0004,北海道,札幌市,座標なし,,,,,,,",
    "01100,0005,北海道,札幌市,LEVELX,,,141.4,43.1,,,",
    `01100,${longId},北海道,札幌市,長い,,,141.4,43.1,,,`,
    // Readings: half-width kana and small kana. The full-width ABC row has no reading.
    "13104,0001,東京都,新宿区,ＡＢＣ　西新宿,一丁目,,139.69,35.69,ｼﾝｼﾞｭｸｸ,ﾆｼｼﾝｼﾞｭｸ,イッチョウメ",
    // A row with a missing reading (empty chome reading) gets no reading.
    "13104,0003,東京都,新宿区,欠け町,三丁目,,139.71,35.71,シンジュクク,カケマチ,",
    "13104,0002,東京都,新宿区,\"カンマ,タブ\t改行\n名\",,,139.7,35.7,,,",
].join("\n") + "\n"
writeFileSync(path.join(files, "zp_town.csv"), csv)

const plan = {
    format: "csv", encoding: "utf-8", header_rows: 1,
    columns: ["lg_code", "machiaza_id", "pref", "city", "oaza_cho", "chome", "ablt_date", "city_kana", "oaza_kana", "chome_kana"].map(c => ({ source: c, name: c, type: "text" })),
    geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom" }, defaultTable: "zp_towns", fileImportable: true,
}
const filled = (s: string | null | undefined): s is string => typeof s === "string" && s.trim() !== ""
const place = (row: Record<string, string | null>) => {
    if (!filled(row.lg_code) || !filled(row.machiaza_id) || filled(row.ablt_date)) { return null }
    const local = [row.oaza_cho, row.chome].filter(filled).join("")
    // No reading for a row that has a chome but no chome reading (a partial reading must not prefix-match).
    const complete = filled(row.oaza_kana) && (!filled(row.chome) || filled(row.chome_kana))
    const kanaLocal = complete ? [row.oaza_kana, row.chome_kana].filter(filled).join("") : ""
    return {
        ...(kanaLocal ? { kanaLocal, kana: (row.city_kana ?? "") + kanaLocal } : {}),
        level: local === "LEVELX" ? "zp.levelx" : filled(row.chome) ? "zp.detail" : "zp.town", code: `${row.lg_code}-${row.machiaza_id}`, parentCode: row.lg_code,
        name: [row.pref, row.city].filter(filled).join("") + local, nameLocal: local,
    }
}
const scenarioDef = (version: string) => ({
    id: "zp.town", group: "zp.g", title: label("towns"), publisher: label("x"), version, homepage: "https://example.com/", licenseClass: "open", license: "x", attribution: "x",
    acquire: { hosts: ["example.com"], approxBytes: 1_000_000, files: [{ url: "https://example.com/zp/zp_town.csv", entry: "zp_town.csv" }] }, plan, provides: { reference: "zp.town" },
})
const geocoder = (searchPlaces: unknown) => ({
    id: "zp.g", label: label("zp"),
    levels: [{ id: "zp.town", rank: "locality", label: label("town") }, { id: "zp.detail", rank: "sublocality", label: label("detail") }],
    references: [{ kind: "zp.town", required: true }],
    fields: ["f"],
    createParser: () => ({ parse: () => ({ f: null }) }),
    steps: [{ level: "zp.town", reference: "zp.town", point: "first", match: [["f", "code"]], address: ["x"] }],
    ...(searchPlaces === undefined ? {} : { searchPlaces }),
})
const zpPack = (searchPlaces: unknown, version = "2026") => ({
    manifest: { id: "zp", apiVersion: 1, version: "0.0.1", name: label("zp"), license: "Apache-2.0" },
    dir: path.join(dataRoot, "zp"),
    pack: {
        references: [{ id: "zp.town", label: label("town"), use: "geocode", columns: { code: "lg_code", geometry: "geom" } }],
        scenarioGroups: [{ id: "zp.g", label: label("g") }],
        scenarios: [scenarioDef(version)],
        geocoders: [geocoder(searchPlaces)],
    },
})
// Readings come from the build's language pack (ja_jp reading), so they are listed in the synthetic pack (absent in builds without packs).
const { PLUGIN_MODULES } = await import("kazamap-shared/plugins.gen")
const READING_MODULES = PLUGIN_MODULES.filter(m => (m.pack as { reading?: unknown }).reading)
const use = (searchPlaces: unknown, version = "2026") => registry.UsePluginModules([zpPack(searchPlaces, version), ...READING_MODULES] as never)
registry.UseActiveRegions(() => null)

const FILES = { "zp.town": [path.join(files, "zp_town.csv")] }
const load = async (options: { force?: boolean, files?: Record<string, string[]> } = {}) => {
    const stages: string[] = []
    try {
        const r = await LoadGeocodePlaces({ files: FILES, ...options, signal: AbortSignal.timeout(120_000), progress: p => {
            const s = `${p.scenario} ${p.index}/${p.total} ${p.stage}`
            if (stages.at(-1) !== s) { stages.push(s) }
        } })
        return { ...r, stages }
    } catch (e) {
        return { error: `${(e as { reason?: string }).reason ?? "error"}: ${(e as Error).message}`, stages }
    }
}
const rows = async () => (await su.query(`SELECT source, level, code, parent_code, name, name_local, key, own_key, kana_key, own_kana_key,
        pg_catalog.round(public.ST_X(geom)::numeric, 3)::float8 AS lng, pg_catalog.round(public.ST_Y(geom)::numeric, 3)::float8 AS lat
    FROM ${SYSTEM_SCHEMA}.geocode_places ORDER BY source, level, code`)).rows
const versions = async () => (await su.query(`SELECT source, scenario_version, row_count, elapsed_ms > 0 AS timed FROM ${SYSTEM_SCHEMA}.geocode_place_versions ORDER BY source`)).rows

// ------------------------------------------------------------------ declaration

// A malformed declaration fails when the pack loads.
const bad = use([{ scenario: "zp.town" }])
check("bad declaration is rejected", bad.failures.some(f => JSON.stringify(f).includes("searchPlaces")))
result.bad_declaration = bad.failures.map(f => f.error ?? String(f))
check("no declaration, no places", (use(undefined), registry.Geocoders().length === 1 && GeocodePlaceDeclarations().length === 0))

const ok = use([{ scenario: "zp.town", place }])
check("pack loads", !ok.failures.length)
result.declarations = GeocodePlaceDeclarations()
result.statuses_before = await GeocodePlaceStatuses()
result.estimates_before = await GeocodePlaceEstimates()

// Settings screen endpoints (list, files to hand over, start). No Redis config, so null while building and start gives 503.
const states = await GeocodePlaceStates()
result.job_states = { places: states.places.map(p => ({ ...p, estimate_seconds: p.estimate_seconds > 0 })), build: states.build }
result.job_files = await GeocodePlaceFiles()
result.job_build_state = await GeocodePlaceBuildState()
result.job_start_no_queue = await StartGeocodePlaceBuild({ force: true }).then(() => "started", e => e instanceof GeocodePlaceError ? `${e.reason} ${e.statusCode}` : String(e))

// ------------------------------------------------------------------ fetch

result.load_first = await load()
result.rows_first = await rows()
result.versions_first = await versions()
const first = result.rows_first as { code: string, key: string, name: string }[]
check("abolished, no point, no level, long code are not used", first.length === 5)
check("key is normalized", first.some(r => r.code === "13104-0001" && r.key === "東京都新宿区abc西新宿一丁目"))
check("escaped values survive", first.some(r => r.code === "13104-0002" && r.name === "東京都新宿区カンマ,タブ\t改行\n名"))

result.statuses_after = await GeocodePlaceStatuses()
result.estimates_after = (await GeocodePlaceEstimates({ force: true })).map(e => ({ ...e, seconds: e.seconds > 0 }))
result.load_again = await load()
// Stale (the scenario version changed).
use([{ scenario: "zp.town", place }], "2027")
result.statuses_stale = await GeocodePlaceStatuses()
result.load_stale = await load()
result.versions_stale = await versions()
// force fetches again (old rows are deleted and re-inserted).
await su.query(`UPDATE ${SYSTEM_SCHEMA}.geocode_places SET name = 'old' WHERE code = '01100-0001'`)
result.load_force = await load({ force: true })
check("force reloads the rows", (await rows()).every(r => r.name !== "old"))

// Look up the created places by name: prefix match, substring from 3 characters, full-width alphanumerics and spaces normalized, LIKE special characters, count.
const found = async (q: string, limit = 10) => (await SearchBuiltPlaces(q, limit)).map(p => `${p.geocoder}:${p.level}:${p.name}`)
result.built_search = {
    "prefix of the full name": await found("札幌市"),
    "own name": await found("北一条"),
    "1 character matches by prefix only": await found("北"),
    "1 character (in the middle) does not match": await found("一"),
    "substring match (3 or more characters)": await found("西新宿"),
    "full-width characters, spaces, upper case": await found("ａｂｃ 西新宿"),
    "special characters of LIKE": await found("%"),
    "no match": await found("存在しない町"),
    "count": await found("札幌市", 1),
    "empty": await found("  "),
}
// Reading: prefix match with hiragana, half-width kana, small kana and long vowel marks normalized. No match for fewer than 2 characters, kanji mixed in, rows without a reading or with a partial one.
result.built_search_kana = {
    "katakana (reading of the full name)": await found("サッポロシ"),
    "hiragana": await found("きたいち"),
    "half-width katakana": await found("ﾐﾅﾐｲﾁｼﾞｮｳ"),
    "small kana in the input become large kana": await found("しんじゅくくにしし"),
    "small kana (tsu) match as large kana": await found("ニシシンジュクイツチョウ"),
    "input in progress": await found("ミナミイ"),
    "own reading": await found("ニシシンジュク"),
    "1 character does not appear": await found("キ"),
    "mixed kanji matches names only": await found("きた一条"),
    "row with a missing reading": await found("カケマチ"),
    "no match": await found("ゼンゼンチガウ"),
}
// Without a pack that supplies readings, kana input does not match as a reading.
const { IsReadingQuery } = await import("kazamap-shared/helpers/search_reading")
check("kana prefix finds the town (only with a reading pack)", IsReadingQuery("サッポロシ")
    ? (await found("サッポロシ")).length === 2 && (await found("ﾐﾅﾐｲﾁｼﾞｮｳ")).length === 1
    : (await found("サッポロシ")).length === 0 && (await found("ﾐﾅﾐｲﾁｼﾞｮｳ")).length === 0)
check("incomplete kana row is not found by kana", (await found("カケマチ")).length === 0)
const place1 = (await SearchBuiltPlaces("北一条", 10))[0]
check("built place has a point", place1 !== undefined && place1.lng === 141.35 && place1.lat === 43.06)
const viaSearch = await SearchPlaces("西新宿", { pgRole: null, userUid: null })
result.search_places = viaSearch.map(r => ({ kind: r.kind, level: r.level, level_label: r.level_label, rank: r.rank, label: r.label, bbox: r.bbox }))

// Tree: places under a master row (code). A place's parent is its municipality code; it is a child when the master code is a prefix (6 and 5 digits for jp). Filter by name, by reading, and count.
const children = async (code: string, q = "", limit = 100) => {
    const r = await BuiltPlaceChildren(code, q, limit)
    return { more: r.more, rows: r.rows.map(p => `${p.level}:${p.code}:${p.own}`) }
}
result.built_children = {
    "under Sapporo-shi (in town id order)": await children("01100"),
    "code with the same beginning (short code)": await children("0110"),
    "filter by name": await children("01100", "南"),
    "filter by reading (hiragana)": await children("01100", "みなみ"),
    "no match": await children("01100", "存在しない町"),
    "code without towns": await children("99999"),
    "cut by count": await children("01100", "", 1),
}
const underBuilt = await BuiltPlacesUnderChecker()
result.built_under = { "札幌市": underBuilt("01100"), "新宿区": underBuilt("13104"), "none": underBuilt("99999") }

// Missing files: fails and the old rows stay.
result.load_missing_file = await load({ force: true, files: { "zp.town": [] } })
check("missing file keeps the rows", (await rows()).length === 5)

// Remove scenarios no longer used (declaration dropped).
use(undefined, "2027")
result.load_removed = await load()
result.rows_removed = await rows()
result.built_search_removed = await found("札幌市")
result.versions_removed = await versions()

await su.query(`TRUNCATE ${TABLES}`)
await su.end()
await Close()

result.failures = failures
compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[GOLDEN] failures", failures)
    process.exit(1)
}
process.exit(0)
