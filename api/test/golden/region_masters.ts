// Golden test for region masters. Runs even in builds without a pack (the built pack is not used; the registry is re-created with a synthetic pack).
// - Row validation (CheckMasterRows, ParseMasterLines): unknown fields, level, code, parent, dates, overlapping validity periods (zero-length version, same start day), bbox, representative point, geometry, extra
// - Registry validation: master definition (zod), duplicate levels, scope list.master (master, level, parentScope)
// - Mirroring (SyncRegionMasters): loaded with the api connection; nothing when the version is the same; reloaded when the file changes; row contents (validity period ends, bbox, geometry type);
//   a file failing validation or missing keeps the previous mirror; a non-polygon geometry rolls back the whole transaction; rows of disabled packs are removed;
//   mirrors with a supplied connection (setup / upgrade CLI shape); two concurrent mirrors load only once; bbox crossing the antimeridian (MultiPolygon of 2 boxes, array of boxes in the scope list)
// - EnsureRegionMasters: no mirror when the version is the same, mirror when it differs
//
//   cd api && npx tsx test/golden/region_masters.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs region_masters: npm run golden:bootstrap). Data files are written to a temp directory

import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, resetSql, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "region_masters.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

setupConfig({})

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(resetSql(["golden_rm_r1"]))
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)

const registry = await import("kazamap-shared/plugin/registry")
const { CheckMasterRows, ParseMasterLines } = await import("kazamap-shared/plugin/types")
const { ParseLonLatBoxes } = await import("kazamap-shared/helpers/lonlat_box")
const { EnsureRegionMasters, MasterToday, SyncRegionMasters } = await import("../../src/manager/region_masters")
const { Close } = await import("kazamap-shared/helpers/db")

// ------------------------------------------------------------------ row validation

const LEVELS = { levels: [{ id: "pref", label: { en_US: "pref" } }, { id: "city", label: { en_US: "city" } }, { id: "ward", label: { en_US: "ward" } }] }
const pref = { level: "pref", code: "01", name: { ja_JP: "北海道", en_US: "Hokkaido" } }
const city = { level: "city", code: "01100", parent: "01", name: { ja_JP: "札幌市" } }
const rowCases: [string, unknown[]][] = [
    ["ok", [pref, city, { level: "ward", code: "01101", parent: "01100", name: { ja_JP: "中央区" } }]],
    ["not an object", [pref, "x"]],
    ["unknown key", [{ ...pref, kana: "ほっかいどう" }]],
    ["unknown level", [{ ...pref, level: "county" }]],
    ["invalid code", [{ ...pref, code: "01 " }]],
    ["top level with parent", [{ ...pref, parent: "00" }]],
    ["no parent", [pref, { ...city, parent: undefined }]],
    ["parent not above", [pref, { ...city, parent: "99" }]],
    ["parent in the same level", [pref, city, { ...city, code: "01101", parent: "01100" }]],
    ["parent in a level above the parent level", [pref, city, { level: "ward", code: "01101", parent: "01", name: { ja_JP: "x" } }]],
    ["empty name", [{ ...pref, name: {} }]],
    ["name not a string", [{ ...pref, name: { ja_JP: 1 } }]],
    ["invalid date", [{ ...pref, validFrom: "2020-02-30" }]],
    ["date format", [{ ...pref, validTo: "2020/10/01" }]],
    ["from after to", [{ ...pref, validFrom: "2021-01-01", validTo: "2020-01-01" }]],
    ["versions", [pref, { ...city, validTo: "2020-01-01" }, { ...city, validFrom: "2020-01-01" }]],
    ["overlap", [pref, { ...city, validTo: "2020-01-02" }, { ...city, validFrom: "2020-01-01" }]],
    ["overlap open ends", [pref, city, { ...city, validFrom: "2020-01-01" }]],
    ["zero-length version", [pref, { ...city, validTo: "2020-01-01" }, { ...city, validFrom: "2020-01-01", validTo: "2020-01-01" }, { ...city, validFrom: "2020-01-01", validTo: "2020-01-01" }]],
    ["zero-length version between", [pref, { ...city, validTo: "2020-01-01" }, { ...city, validFrom: "2020-01-01", validTo: "2020-01-01" }, { ...city, validFrom: "2020-01-02" }]],
    ["same code in another level", [pref, { ...city, code: "01" }]],
    ["bbox ok", [{ ...pref, bbox: [140, 41, 145, 45] }]],
    ["bbox crosses the antimeridian", [{ ...pref, bbox: [170, 50, -170, 55] }]],
    ["bbox south > north", [{ ...pref, bbox: [140, 45, 145, 41] }]],
    ["bbox east beyond 180 (crosses the antimeridian)", [{ ...pref, bbox: [140, 41, 181, 45] }]],
    ["bbox out of range", [{ ...pref, bbox: [181, 41, 182, 45] }]],
    ["bbox east wraps past the west", [{ ...pref, bbox: [140, 41, 501, 45] }]],
    // array of boxes split at the antimeridian
    ["bbox boxes split at the antimeridian", [{ ...pref, bbox: [[172, 51, 180, 72], [-180, 51, -130, 72]] }]],
    ["bbox boxes in the other order", [{ ...pref, bbox: [[-180, 51, -130, 72], [172, 51, 180, 72]] }]],
    ["bbox one box in an array", [{ ...pref, bbox: [[140, 41, 145, 45]] }]],
    ["bbox boxes away from the antimeridian", [{ ...pref, bbox: [[140, 41, 145, 45], [150, 41, 155, 45]] }]],
    ["bbox boxes with different south", [{ ...pref, bbox: [[172, 50, 180, 72], [-180, 51, -130, 72]] }]],
    ["bbox boxes overlapping", [{ ...pref, bbox: [[-170, 51, 180, 72], [-180, 51, -160, 72]] }]],
    ["bbox three boxes", [{ ...pref, bbox: [[172, 51, 180, 72], [-180, 51, -130, 72], [0, 0, 1, 1]] }]],
    ["bbox empty array", [{ ...pref, bbox: [] }]],
    ["bbox box west > east in an array", [{ ...pref, bbox: [[172, 51, -130, 72]] }]],
    ["bbox length", [{ ...pref, bbox: [140, 41, 145] }]],
    ["point", [{ ...pref, point: [141.35, 43.06] }]],
    ["point NaN", [{ ...pref, point: [141.35, null] }]],
    ["geometry not base64", [{ ...pref, geometry: "AAA@" }]],
    ["extra ok", [{ ...pref, extra: { lg_code: "010006", kana: "ほっかいどう" } }]],
    ["extra key", [{ ...pref, extra: { LG: "010006" } }]],
    ["extra value", [{ ...pref, extra: { lg_code: 10006 } }]],
]
result.check_rows = Object.fromEntries(rowCases.map(([label, rows]) => [label, CheckMasterRows(LEVELS, rows)]))
// The plugin-api bbox check (isMasterBBox) mirrors ParseLonLatBoxes in shared. Using bbox examples, passing the check and being readable agree (reported by the names of the examples that disagree)
result.bbox_readers_disagree = rowCases.filter(([, rows]) => rows.length === 1 && (rows[0] as { bbox?: unknown }).bbox !== undefined)
    .filter(([, rows]) => (CheckMasterRows(LEVELS, rows) === null) !== (ParseLonLatBoxes((rows[0] as { bbox: unknown }).bbox) !== null))
    .map(([label]) => label)
result.parse_lines = Object.fromEntries(([
    ["two lines", `{"a":1}\n{"b":2}\n`],
    ["crlf", `{"a":1}\r\n{"b":2}\r\n`],
    ["no last newline", `{"a":1}`],
    ["empty", ""],
    ["empty line", `{"a":1}\n\n{"b":2}\n`],
    ["not json", `{"a":1}\n{b}\n`],
] as const).map(([label, text]) => { const r = ParseMasterLines(text); return [label, typeof r === "string" ? r : r.length] }))

// ------------------------------------------------------------------ synthetic pack

const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-masters-"))
const label = (s: string) => ({ en_US: s })
const SOURCE = { name: label("golden"), license: "CC BY 4.0", attribution: "golden", asOf: "2024-01-31" }
const masterDef = (ns: string, extra: Record<string, unknown> = {}) => ({
    id: `${ns}.area`, label: label("area"), levels: [{ id: "pref", label: label("pref") }, { id: "city", label: label("city") }],
    file: "data/masters/area.jsonl", source: SOURCE, ...extra,
})
const scope = (id: string, list: unknown) => ({ id, label: label(id), pattern: "[0-9]{2,5}", list })
const scenarioWith = (ns: string, scopes: unknown[]) => ({
    id: `${ns}.p`, group: `${ns}.g`, title: label("p"), publisher: label("x"), version: "2020", homepage: "https://example.com/",
    licenseClass: "open", license: "x", attribution: "x",
    acquire: { hosts: ["example.com"], scopes, files: [{ url: "https://example.com/a.zip", entry: "a.csv" }], approxBytes: 1 },
    plan: { format: "csv", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false },
})
/** dir: null is a pack without a directory (when plugins.gen.ts is stale). */
const packModule = (ns: string, pack: Record<string, unknown>, dir: string | null = path.join(dataRoot, ns)) => ({
    manifest: { id: ns, apiVersion: 1, version: "0.0.1", name: label(ns), license: "Apache-2.0" },
    pack, ...dir !== null ? { dir } : {},
})

const registryCases: [string, Record<string, unknown>][] = [
    ["ok", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        scope("pref", { master: "zk.area", level: "pref" }),
        scope("city", { master: "zk.area", level: "city", parentScope: "pref", asOf: "2020-10-01", value: "extra.lg_code" }),
    ])] }],
    ["file outside data/", { masters: [masterDef("zk", { file: "../area.jsonl" })] }],
    ["file not jsonl", { masters: [masterDef("zk", { file: "data/area.json" })] }],
    ["unknown key", { masters: [masterDef("zk", { url: "https://example.com" })] }],
    ["id outside the namespace", { masters: [masterDef("zk", { id: "other.area" })] }],
    ["duplicate level", { masters: [masterDef("zk", { levels: [{ id: "pref", label: label("a") }, { id: "pref", label: label("b") }] })] }],
    ["bad asOf", { masters: [masterDef("zk", { source: { ...SOURCE, asOf: "2024-1-31" } })] }],
    // how names are joined
    ["nameJoin ok", { masters: [masterDef("zk", { nameJoin: { ja_JP: { separator: "", order: "top_down" }, en_US: { separator: ", ", order: "bottom_up" } } })] }],
    ["nameJoin bad order", { masters: [masterDef("zk", { nameJoin: { en_US: { separator: ", ", order: "reverse" } } })] }],
    // time zone of "today"
    ["timeZone ok", { masters: [masterDef("zk", { timeZone: "Asia/Tokyo" })] }],
    ["timeZone unknown", { masters: [masterDef("zk", { timeZone: "Mars/Olympus" })] }],
    // the parent scope value is a code of the same master
    ["parentScope with extra values", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        scope("pref", { master: "zk.area", level: "pref", value: "extra.lg_code" }),
        scope("city", { master: "zk.area", level: "city", parentScope: "pref" }),
    ])] }],
    ["parentScope of another master", { masters: [masterDef("zk"), masterDef("zk", { id: "zk.other" })], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        scope("pref", { master: "zk.other", level: "pref" }),
        scope("city", { master: "zk.area", level: "city", parentScope: "pref" }),
    ])] }],
    ["parentScope of fixed values with bbox", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        { id: "pref", label: label("pref"), pattern: "[0-9]{2}", values: [{ value: "01", label: label("a") }], bbox: { master: "zk.area", level: "pref" } },
        scope("city", { master: "zk.area", level: "city", parentScope: "pref" }),
    ])] }],
    ["parentScope of fixed values with an extra bbox", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        { id: "pref", label: label("pref"), pattern: "[0-9]{2}", values: [{ value: "01", label: label("a") }], bbox: { master: "zk.area", level: "pref", value: "extra.lg_code" } },
        scope("city", { master: "zk.area", level: "city", parentScope: "pref" }),
    ])] }],
    ["parentScope of fixed values without bbox", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        { id: "pref", label: label("pref"), pattern: "[0-9]{2}", values: [{ value: "01", label: label("a") }] },
        scope("city", { master: "zk.area", level: "city", parentScope: "pref" }),
    ])] }],
    ["unknown master", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("pref", { master: "zk.none", level: "pref" })])] }],
    ["unknown level", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("pref", { master: "zk.area", level: "ward" })])] }],
    ["parentScope missing", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("city", { master: "zk.area", level: "city", parentScope: "pref" })])] }],
    ["parentScope itself", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("city", { master: "zk.area", level: "city", parentScope: "city" })])] }],
    ["parentScope on the top level", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("pref", { master: "zk.area", level: "pref" }), scope("p2", { master: "zk.area", level: "pref", parentScope: "pref" })])] }],
    ["bad value", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("pref", { master: "zk.area", level: "pref", value: "name" })])] }],
    ["bad list asOf", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("pref", { master: "zk.area", level: "pref", asOf: "2020" })])] }],
    // levels as an array (e-Stat and ABR: municipalities and wards of designated cities)
    ["levels ok", { masters: [masterDef("zk", { levels: ["pref", "city", "ward"].map(id => ({ id, label: label(id) })) })], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        scope("pref", { master: "zk.area", level: "pref" }),
        scope("city", { master: "zk.area", level: ["city", "ward"], parentScope: "pref" }),
    ])] }],
    ["levels unknown", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("city", { master: "zk.area", level: ["city", "county"] })])] }],
    ["levels duplicate", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("city", { master: "zk.area", level: ["city", "city"] })])] }],
    ["levels empty", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [scope("city", { master: "zk.area", level: [] })])] }],
    ["levels with the top level and parentScope", { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        scope("pref", { master: "zk.area", level: "pref" }),
        scope("city", { master: "zk.area", level: ["pref", "city"], parentScope: "pref" }),
    ])] }],
    // master that looks up the bbox of fixed-list values
    ...([
        ["bbox ok", { master: "zk.area", level: "pref", value: "extra.lg_code" }, true],
        ["bbox unknown master", { master: "zk.none", level: "pref" }, true],
        ["bbox unknown level", { master: "zk.area", level: "ward" }, true],
        ["bbox bad value", { master: "zk.area", level: "pref", value: "name" }, true],
        ["bbox without values", { master: "zk.area", level: "pref" }, false],
    ] as const).map(([l, bbox, withValues]): [string, Record<string, unknown>] => [l, { masters: [masterDef("zk")], scenarioGroups: [{ id: "zk.g", label: label("g") }], scenarios: [scenarioWith("zk", [
        { id: "pref", label: label("pref"), pattern: "[0-9]{2}", bbox, ...withValues ? { values: [{ value: "01", label: label("a") }] } : {} },
    ])] }]),
]
result.registry = Object.fromEntries(registryCases.map(([l, pack]) => {
    const r = registry.UsePluginModules([packModule("zk", pack)] as never)
    return [l, r.failures[0]?.error ?? (r.packs[0]?.pack.masters?.length ? "ok" : "no masters")]
}))
// A master of a previously loaded pack can be named from the scope of another pack
{
    const r = registry.UsePluginModules([
        packModule("zk", { masters: [masterDef("zk")] }),
        packModule("zl", { scenarioGroups: [{ id: "zl.g", label: label("g") }], scenarios: [scenarioWith("zl", [scope("pref", { master: "zk.area", level: "pref" })])] }),
    ] as never)
    result.registry_other_pack = r.failures.map(f => f.error)
}
// Master's "today": the date in timeZone (UTC when absent). 2024-01-31 16:00 UTC is 2024-02-01 in Tokyo
{
    registry.UsePluginModules([packModule("zk", { masters: [masterDef("zk", { timeZone: "Asia/Tokyo" })] }), packModule("zl", { masters: [masterDef("zl")] })] as never)
    const at = new Date("2024-01-31T16:00:00Z")
    result.master_today = { tokyo: MasterToday("zk.area", at), utc: MasterToday("zl.area", at), unknown_master: MasterToday("zz.area", at) }
}

// ------------------------------------------------------------------ data files

const twkb = async (wkt: string) => (await su.query<{ b: string }>(
    "SELECT pg_catalog.replace(pg_catalog.encode(public.ST_AsTWKB(public.ST_GeomFromText($1, 4326), 5), 'base64'), E'\\n', '') AS b", [wkt])).rows[0].b
const SQUARE = await twkb("POLYGON((140 40, 141 40, 141 41, 140 41, 140 40))")
const MULTI = await twkb("MULTIPOLYGON(((140 40, 140.5 40, 140.5 40.5, 140 40), (140.1 40.05, 140.2 40.05, 140.2 40.1, 140.1 40.05)), ((141 41, 141.5 41, 141.5 41.5, 141 41)))")
const POINT = await twkb("POINT(140 40)")

const writeMaster = (ns: string, rows: unknown[] | string) => {
    const dir = path.join(dataRoot, ns, "data/masters")
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "area.jsonl"), typeof rows === "string" ? rows : rows.map(r => JSON.stringify(r)).join("\n") + "\n")
}
const V1 = [
    { level: "pref", code: "01", name: { ja_JP: "甲県", en_US: "Ko" }, bbox: [140, 40, 141, 41], point: [140.5, 40.5], geometry: SQUARE, extra: { kana: "こうけん" } },
    { level: "city", code: "01001", parent: "01", name: { ja_JP: "乙市" }, validTo: "2020-01-01", geometry: MULTI },
    { level: "city", code: "01001", parent: "01", name: { ja_JP: "乙市" }, validFrom: "2020-01-01", validTo: "2020-01-01" },
    { level: "city", code: "01001", parent: "01", name: { ja_JP: "乙市" }, validFrom: "2020-01-01" },
    { level: "city", code: "01002", parent: "01", name: { ja_JP: "丙町" }, validFrom: "2005-04-01", validTo: "2020-01-01", extra: { lg_code: "010022" } },
]
writeMaster("zm", V1)
writeMaster("zn", [{ level: "pref", code: "02", name: { ja_JP: "丁県" } }])

const tableRows = async () => (await su.query(`
    SELECT master_id, level, code, parent_code, name, valid_from::text, valid_to::text, public.ST_AsText(bbox) AS bbox, public.ST_AsText(point) AS point,
        public.GeometryType(geom) AS geom_type, public.ST_NumGeometries(geom) AS parts, public.ST_SRID(geom) AS srid,
        pg_catalog.round(public.ST_Area(geom)::numeric, 4)::float8 AS area, extra
    FROM ${SYSTEM_SCHEMA}.region_masters ORDER BY master_id, level, code, valid_from`)).rows
const versions = async () => (await su.query(`SELECT master_id, pack_id, pack_version, pg_catalog.left(sha256, 12) AS sha, row_count FROM ${SYSTEM_SCHEMA}.region_master_versions ORDER BY master_id`)).rows
const shaOf = async (id: string) => (await su.query(`SELECT sha256 FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = $1`, [id])).rows[0]?.sha256 ?? null
const sync = async (client?: pg.Client) => {
    try {
        return await SyncRegionMasters(client)
    } catch (e) {
        return { error: String((e as Error)?.message ?? e).replace(/"position":\d+,?/g, "").slice(0, 300) }
    }
}

const masters = (pack: Record<string, unknown>) => ({ masters: [masterDef(String(pack.ns))], ...pack.extra as object })
const use = (...mods: unknown[]) => { const r = registry.UsePluginModules(mods as never); check("packs load", !r.failures.length) }
const ZM = packModule("zm", masters({ ns: "zm" }))
const ZN = packModule("zn", masters({ ns: "zn" }))

use(ZM, ZN)
result.sync_first = await sync()
result.rows_first = await tableRows()
result.versions_first = await versions()
result.sync_again = await sync()

// Reloaded when the file changes (rows are replaced)
const V2 = [...V1.slice(0, 4), { level: "city", code: "01003", parent: "01", name: { ja_JP: "戊村" } }]
writeMaster("zm", V2)
result.sync_changed = await sync()
result.rows_changed = (await tableRows()).filter(r => r.master_id === "zm.area").map(r => `${r.level} ${r.code} [${r.valid_from}, ${r.valid_to})`)

// Fails validation or not found: keeps the previous mirror
const before = await shaOf("zm.area")
writeMaster("zm", [...V2, { level: "city", code: "01004", parent: "99", name: { ja_JP: "x" } }])
result.sync_bad_rows = await sync()
writeMaster("zm", `${JSON.stringify(V2[0])}\n\n`)
result.sync_bad_lines = await sync()
use(packModule("zm", masters({ ns: "zm" }), null), ZN)
result.sync_no_dir = await sync()
use(packModule("zm", masters({ ns: "zm" }), path.join(dataRoot, "missing")), ZN)
result.sync_missing_file = await sync()
check("bad files keep the previous copy", await shaOf("zm.area") === before)
result.rows_kept = (await tableRows()).filter(r => r.master_id === "zm.area").length

// Geometry is not a polygon: rolled back with the whole transaction (the reload of zn is not applied either)
use(ZM, ZN)
writeMaster("zm", V2)
writeMaster("zn", [{ level: "pref", code: "02", name: { ja_JP: "丁県" }, geometry: POINT }])
const znBefore = await shaOf("zn.area")
result.sync_point = await sync()
check("a failed insert rolls back", await shaOf("zm.area") === before && await shaOf("zn.area") === znBefore)
writeMaster("zn", [{ level: "pref", code: "02", name: { ja_JP: "丁県" } }, { level: "city", code: "02001", parent: "02", name: { ja_JP: "己市" } }])

// Mirror with a supplied connection (setup / upgrade CLI)
const direct = new pg.Client({ connectionString: SUPERUSER_URL })
await direct.connect()
result.sync_with_client = await sync(direct)
await direct.end()
result.versions_with_client = await versions()

// The upgrade CLI (removeStale: false) does not remove rows of disabled packs
use(ZM)
result.sync_keep_stale = await SyncRegionMasters(undefined, "golden", { removeStale: false }).catch(e => ({ error: String(e) }))
result.versions_keep_stale = await versions()

// Rows of disabled packs (not in the build / enabled regions) are removed
result.sync_removed = await sync()
result.versions_removed = await versions()
result.rows_removed = (await tableRows()).filter(r => r.master_id === "zn.area").length

// Two concurrent mirrors: one at a time via advisory lock; the later one does nothing because the version is the same
writeMaster("zm", V1)
const both = await Promise.all([sync(), sync()])
result.sync_concurrent = both.map(r => "loaded" in r ? { loaded: r.loaded.length, unchanged: r.unchanged.length } : r).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))

// EnsureRegionMasters: no mirror when the version is the same, mirror when it differs, concurrent calls are merged into one
const loadedAt = async () => (await su.query(`SELECT loaded_at FROM ${SYSTEM_SCHEMA}.region_master_versions WHERE master_id = 'zm.area'`)).rows[0]?.loaded_at?.getTime()
const t0 = await loadedAt()
await EnsureRegionMasters()
check("ensure does nothing when up to date", await loadedAt() === t0)
writeMaster("zm", V2)
const [p1, p2] = [EnsureRegionMasters(), EnsureRegionMasters()]
check("concurrent ensure calls share one run", p1 === p2)
await p1
check("ensure loads a changed file", await loadedAt() !== t0)
result.rows_ensure = (await tableRows()).filter(r => r.master_id === "zm.area").length
use(ZM, ZN)
await EnsureRegionMasters()
result.versions_ensure = await versions()

// bbox crossing the antimeridian: a box with west > east, the east +360 notation, and an array of boxes all map to a MultiPolygon of 2 boxes,
// and the scope list (ScenarioScopeValues) returns an array of boxes (ordered [west, south, 180, north], [-180, south, east, north])
{
    const { ScenarioScopeValues } = await import("../../src/manager/ingest/reference")
    use(packModule("zm", { masters: [masterDef("zm")], scenarioGroups: [{ id: "zm.g", label: label("g") }], scenarios: [scenarioWith("zm", [scope("pref", { master: "zm.area", level: "pref" })])] }))
    writeMaster("zm", [
        { level: "pref", code: "01", name: { en_US: "inside" }, bbox: [140, 40, 141, 41] },
        { level: "pref", code: "02", name: { en_US: "west > east" }, bbox: [172.4, 51.2, -129.9, 71.4] },
        { level: "pref", code: "03", name: { en_US: "east + 360" }, bbox: [172.4, 51.2, 230.1, 71.4] },
        { level: "pref", code: "04", name: { en_US: "boxes" }, bbox: [[172.4, 51.2, 180, 71.4], [-180, 51.2, -129.9, 71.4]] },
        { level: "pref", code: "05", name: { en_US: "boxes in the other order" }, bbox: [[-180, 51.2, -129.9, 71.4], [172.4, 51.2, 180, 71.4]] },
        { level: "pref", code: "06", name: { en_US: "west on 180" }, bbox: [180, 51.2, -129.9, 71.4] },
        { level: "pref", code: "07", name: { en_US: "no bbox" } },
    ])
    result.antimeridian_sync = await sync()
    result.antimeridian_rows = (await su.query(`SELECT code, public.GeometryType(bbox) AS type, public.ST_AsText(bbox) AS bbox
        FROM ${SYSTEM_SCHEMA}.region_masters WHERE master_id = 'zm.area' ORDER BY code`)).rows
    result.antimeridian_scope_values = (await ScenarioScopeValues("zm.p", "pref", null, null))?.map(v => ({ value: v.value, bbox: v.bbox ?? null }))
}

// bbox column is MultiPolygon
result.bbox_column = (await su.query(`SELECT pg_catalog.format_type(a.atttypid, a.atttypmod) AS type FROM pg_catalog.pg_attribute a
    WHERE a.attrelid = '${SYSTEM_SCHEMA}.region_masters'::regclass AND a.attname = 'bbox'`)).rows[0]?.type

await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)
await su.end()
await Close()

result.failures = failures
compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[GOLDEN] failures", failures)
    process.exit(1)
}
process.exit(0)
