// Golden test for region packs (plugins/<id>/; uses no DB).
// - plugin-api/gen.mjs: generation of plugins.gen.ts (narrowed by KAZAMAP_PLUGINS, broken JSON is skipped, an unknown id gives a warning)
// - LoadPacks: the manifest is checked with zod; only the failing pack is disabled and the rest are used
// - checks of scenarios and manifests (data only), expansion of URL templates, and zip entries
// - the hooks of a build with packs (format aliases, GET /scenarios, narrowing by region, blocking of enabled regions) are checked in plugins_jp.ts of the pack repository
//   (plugins/all_jp/test/golden for the Japanese pack)
//
//   cd api && npx tsx test/golden/plugins.ts

import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GEN = path.join(HERE, "../../../plugin-api/gen.mjs")
const FIXTURES = path.join(HERE, "fixtures/plugins")
const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const { LoadPacks } = await import("kazamap-shared/plugin/registry")

// ---- gen.mjs
const gen = (only: string) => {
    const out = path.join(mkdtempSync(path.join(tmpdir(), "kazamap-golden-plugins-")), "plugins.gen.ts")
    const r = spawnSync("node", [GEN, "--plugins", FIXTURES, "--out", out], { env: { ...process.env, KAZAMAP_PLUGINS: only }, encoding: "utf8" })
    const text = readFileSync(out, "utf8")
    return {
        status: r.status,
        // Packs are read from the guarded copy (plugins.guarded/ next to out) together with the marker (__kz_guarded)
        imports: [...text.matchAll(/^import pack_\d+(?:, \{ __kz_guarded as guarded_\d+ \})? from "(.+)"$/gm)].map(m => m[1].replace(/^.*fixtures\//, "fixtures/")),
        ids: [...text.matchAll(/manifest: \{"id":"([^"]+)"/g)].map(m => m[1]),
        stderr: r.stderr.trim().split("\n").filter(Boolean).map(l => l.replaceAll(FIXTURES, "<fixtures>")),
    }
}
result["gen"] = { all: gen(""), only_bbb: gen("bbb"), missing: gen("bbb,zzz") }
check("gen: broken JSON (ccc) is skipped", (result.gen as { all: { ids: string[] } }).all.ids.join() === "aaa,bbb")
check("gen: narrowed by KAZAMAP_PLUGINS", (result.gen as { only_bbb: { ids: string[] } }).only_bbb.ids.join() === "bbb")

// ---- LoadPacks
const warn = console.warn
const warnings: string[] = []
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const good = { manifest: { id: "xx", apiVersion: 1, version: "1.0.0", name: { en_US: "XX" }, license: "MIT" }, pack: { basemaps: [{ id: "xx_map", label: { en_US: "XX" }, type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] }], fonts: [{ id: "xx_font", label: { en_US: "XX" }, fonts: ["XX Regular"] }] } }
const loaded = LoadPacks([
    good,
    { manifest: { id: "BAD ID", apiVersion: 1, version: "1", name: { en_US: "x" }, license: "MIT" }, pack: {} },
    { manifest: { id: "old", apiVersion: 0, version: "1", name: { en_US: "x" }, license: "MIT" }, pack: {} },
    { manifest: { id: "nopack", apiVersion: 1, version: "1", name: { en_US: "x" }, license: "MIT" }, pack: 42 },
    { manifest: { ...good.manifest }, pack: {} },
    { manifest: { id: "wrapped", apiVersion: 1, version: "1", name: { en_US: "x" }, license: "MIT" }, pack: { default: { fonts: [] } } },
    { manifest: null, pack: {} },
])
console.warn = warn
result["load"] = { ids: loaded.packs.map(p => p.manifest.id), failures: loaded.failures, warnings }
check("LoadPacks: only the broken ones are disabled; the rest are used", loaded.packs.map(p => p.manifest.id).join() === "xx,wrapped" && loaded.failures.length === 5)

// ---- LoadPacks: checks of the import hooks (IDs start with the pack id; IDs and aliases do not overlap; macros start with kz_<id>_)
const manifest = (id: string) => ({ id, apiVersion: 1, version: "1", name: { en_US: id }, license: "MIT" })
const normalizer = (id: string, macros: string[] = [], aliases?: string[]) =>
    ({ id, aliases, label: { en_US: id }, types: ["date"], guessType: "date", looksLike: () => false, apply: (v: string) => v, macros, sql: "{value}" })
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const ingestLoaded = LoadPacks([
    { manifest: manifest("aa"), pack: { normalizers: [normalizer("aa.date", ["CREATE OR REPLACE TEMP MACRO kz_aa_date(s) AS s"], ["date"])] } },
    { manifest: manifest("bb"), pack: { normalizers: [normalizer("aa.other")] } },
    { manifest: manifest("cc"), pack: { codeKeys: [{ id: "cc.code", aliases: ["date"], label: {}, normalize: () => null, keySql: "{value}", looksLike: () => false, reference: "municipality" }] } },
    { manifest: manifest("dd"), pack: { normalizers: [normalizer("dd.date", ["CREATE OR REPLACE TEMP MACRO kz_date(s) AS s"])] } },
    { manifest: manifest("ee"), pack: { normalizers: [normalizer("ee.date", ["DROP TABLE x; CREATE OR REPLACE TEMP MACRO kz_ee_date(s) AS s"])] } },
])
console.warn = warn
result["load_ingest"] = { ids: ingestLoaded.packs.map(p => p.manifest.id), failures: ingestLoaded.failures }
check("LoadPacks: disabled by namespace, overlapping aliases and macro names", ingestLoaded.packs.map(p => p.manifest.id).join() === "aa" && ingestLoaded.failures.length === 4)

// ---- LoadPacks: checks of the open data manifest (data only with zod; a distributor exists; the fetch host is a host name only;
// a range is a fixed list or has a pattern; the template host is in hosts and {...} is only for the each range; acquire needs a plan; regular expressions are readable)
const acquire = (extra: Record<string, unknown> = {}) => ({ hosts: ["example.com"], files: [{ url: "https://example.com/a.zip", entry: "a.csv" }], approxBytes: 1, ...extra })
const scenario = (id: string, extra: Record<string, unknown> = {}) => ({
    id, group: "ff.g", title: { en_US: id }, publisher: { en_US: "p" }, version: "1", licenseClass: "open", license: "l", attribution: "a", homepage: "https://example.com/",
    acquire: acquire(), plan: { format: "csv", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false }, ...extra,
})
const groupsOf = (id: string) => [{ id: `${id}.g`, label: { en_US: "G" } }]
const scenarioPack = (id: string, extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
    ({ manifest: manifest(id), pack: { scenarioGroups: groupsOf(id), scenarios: [scenario(`${id}.a`, { group: `${id}.g`, ...extra })], ...more } })
const scopeS = { id: "s", label: {}, values: [{ value: "1", label: {} }, { value: "2", label: {} }] }
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const scenarioLoaded = LoadPacks([
    scenarioPack("ff", { acquire: acquire({ scopes: [scopeS] }) }),
    { manifest: manifest("gg"), pack: { scenarioGroups: groupsOf("gg"), scenarios: [scenario("gg.a")] } },
    scenarioPack("hh", { acquire: acquire({ hosts: ["example.com:8443"] }) }),
    scenarioPack("ii", { acquire: acquire({ hosts: ["169.254.169.254"] }) }),
    scenarioPack("jj", { acquire: acquire({ scopes: [{ id: "s", label: {} }] }) }),
    // Column presets are also part of the manifest
    scenarioPack("kk", { columnPreset: { columns: [{ source: "A_1", name: "a", label: "a" }], patterns: [{ re: "B_(\\d+)", name: "b_$1", label: "b $1" }] } }),
    { manifest: manifest("ll"), pack: { normalizers: [normalizer("ll.n")], readers: [{ id: "ll.r", aliases: ["ll.n"], kind: "table" }] } },
    // Functions (downloads, validate, detectFile) cannot be held
    scenarioPack("mm", { downloads: () => [] }),
    scenarioPack("nn", { acquire: acquire({ files: [{ url: "https://evil.example/a.zip", entry: "a" }] }) }),
    scenarioPack("oo", { acquire: acquire({ scopes: [scopeS], files: [{ url: "https://example.com/{x}.zip", entry: "a", each: "s" }] }) }),
    scenarioPack("pp", { plan: undefined }),
    scenarioPack("qq", { acquire: acquire({ scopes: [{ id: "s", label: {}, pattern: "[0-9]{6}", codeKey: "qq.none" }] }) }),
    scenarioPack("rr", { detect: { columns: ["a"], values: { a: "([" } } }),
    scenarioPack("tt", { acquire: acquire({ files: [{ url: "https://{s}.example.com/a.zip", entry: "a" }], scopes: [scopeS] }) }),
    // Not writing columns (keep the original columns) passes; dissolve (and reference data) rejects it
    scenarioPack("uu", { plan: { format: "shapefile", geometry: { type: "native", column: "geom", srid: 4326 }, defaultTable: "t", fileImportable: true } }),
    // only (files whose version year and inner hierarchy differ by value): only the values of the each range list; each is required
    scenarioPack("xx", { acquire: acquire({ scopes: [scopeS], files: [
        { url: "https://example.com/v1/{s}.zip", entry: "a_{s}.csv", each: "s", ifEmpty: "all", only: ["1"] },
        { url: "https://example.com/v2/{s}.zip", entry: "b/{s}.csv", each: "s", ifEmpty: "all", only: ["2"] },
    ] }) }),
    scenarioPack("yy", { acquire: acquire({ scopes: [scopeS], files: [{ url: "https://example.com/{s}.zip", entry: "a", each: "s", only: ["3"] }] }) }),
    scenarioPack("ww", { plan: { format: "csv", columns: [], column_case: "lower", geometry: { type: "none" }, defaultTable: "t", fileImportable: false } }),
    scenarioPack("vv", { plan: { format: "shapefile", geometry: { type: "native", column: "geom", srid: 4326 }, dissolve: { by: ["a"] }, defaultTable: "t", fileImportable: true } }),
    // `*` in entry (all matching .shp): only for a Shapefile Plan; positional reference (part) rejects it
    scenarioPack("za", {
        acquire: acquire({ scopes: [scopeS], files: [{ url: "https://example.com/{s}.zip", entry: "d_{s}/shp/*.shp", each: "s", ifEmpty: "all" }] }),
        plan: { format: "shapefile", geometry: { type: "native", column: "geom", srid: 4326 }, defaultTable: "t", fileImportable: true },
    }),
    scenarioPack("zb", { acquire: acquire({ files: [{ url: "https://example.com/a.zip", entry: "*.csv" }] }) }),
    scenarioPack("zc", {
        acquire: acquire({ files: [{ url: "https://example.com/a.zip", entry: "a.shp" }, { url: "https://example.com/p.zip", entry: "*.shp", part: "pos" }] }),
        plan: { format: "shapefile", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false, join: { keys: ["k"], columns: ["x"] } },
    }),
    // Guidance for manual download: guidance only (no fetch, no Plan) passes; registration alone is rejected; the entry point is https only
    scenarioPack("zd", {
        acquire: undefined, plan: undefined,
        guide: { url: "https://example.com/dl", steps: [{ en_US: "Sign in" }, { en_US: "Download" }], file: { en_US: "a.zip" }, notes: [{ en_US: "n" }] },
        registration: { url: "https://example.com/signup", summary: { en_US: "Sign up" }, steps: [{ en_US: "s" }] },
        notices: [{ en_US: "pass it on" }],
    }),
    scenarioPack("ze", { registration: { url: "https://example.com/signup", summary: { en_US: "Sign up" }, steps: [{ en_US: "s" }] } }),
    scenarioPack("zf", { acquire: undefined, plan: undefined, guide: { url: "http://example.com/dl", steps: [{ en_US: "s" }] } }),
    // transform of a Plan: passes; cannot be combined with a positional reference join
    scenarioPack("zi", { plan: { format: "csv", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false, transform: { sql: "SELECT * FROM source" } } }),
    scenarioPack("zh", {
        acquire: acquire({ files: [{ url: "https://example.com/a.zip", entry: "a.csv" }, { url: "https://example.com/p.zip", entry: "p.csv", part: "pos" }] }),
        plan: { format: "csv", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false, join: { keys: ["k"], columns: ["x"] }, transform: { sql: "SELECT * FROM source" } },
    }),
    // Per-range templates (each, ifEmpty, onlyIfEmpty)
    scenarioPack("ss", {
        acquire: acquire({
            hosts: ["example.com"],
            scopes: [scopeS, { id: "c", label: {}, pattern: "[a-z/.]{1,8}" }],
            files: [
                { url: "https://example.com/all.zip", entry: "all.csv", onlyIfEmpty: "s" },
                { url: "https://example.com/s/{s}.zip", entry: "s_{s}.csv", each: "s" },
                { url: "https://example.com/pos/{s}.zip", entry: "pos_{s}.csv", each: "s", ifEmpty: "all", part: "pos" },
                { url: "https://example.com/c/{c}.zip", entry: "c_{c}.csv", each: "c" },
            ],
        }),
        plan: { format: "csv", columns: [], geometry: { type: "none" }, defaultTable: "t", fileImportable: false, join: { keys: ["k"], columns: ["x"] } },
    }),
])
console.warn = warn
result["load_scenarios"] = { ids: scenarioLoaded.packs.map(p => p.manifest.id), failures: scenarioLoaded.failures }
check("LoadPacks: disabled by scenario source, host, scope, template, function, omitted columns, * in entry and guidance",
    scenarioLoaded.packs.map(p => p.manifest.id).join() === "ff,kk,uu,xx,za,zd,zi,ss" && scenarioLoaded.failures.length === 20)

// ---- LoadPacks: whole scenarios (tables). Only file and URL imports; exactly one of plan and the others; the grouping rules only together with tables;
// exactly one of rule and match; rules do not overlap within the rule's range; the format of match is the same as plan; each plan gets the same checks as one table
const tablePlan = (extra: Record<string, unknown> = {}) => ({ format: "csv", geometry: { type: "none" }, defaultTable: "t", fileImportable: true, ...extra })
const tableRules = { version: 1, groups: [{ match_re: "a_(\\d+)\\.csv", series: "a_{1}" }, { match: "b.csv", series: "b" }] }
const tablesPack = (id: string, tables: unknown[], extra: Record<string, unknown> = {}) =>
    scenarioPack(id, { acquire: undefined, plan: undefined, seriesRules: tableRules, tables, ...extra })
const ruleTable = (rule: number, plan = tablePlan()) => ({ rule, match: null, plan })
const matchTable = (columns: string[], plan = tablePlan(), format = "csv") => ({ rule: null, match: { format, columns }, plan })
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const tablesLoaded = LoadPacks([
    tablesPack("ta", [ruleTable(0), ruleTable(1, tablePlan({ format: "xlsx" })), matchTable(["x", "y"])]),
    // No rule (a zip with automatic sorting only) can have match alone
    tablesPack("tb", [matchTable(["x"])], { seriesRules: undefined }),
    tablesPack("tc", [ruleTable(0)], { plan: tablePlan() }),
    tablesPack("td", [ruleTable(0)], { acquire: acquire() }),
    tablesPack("te", [ruleTable(2)]),
    tablesPack("tf", [ruleTable(0), ruleTable(0)]),
    tablesPack("tg", [{ rule: 0, match: { format: "csv", columns: ["x"] }, plan: tablePlan() }]),
    tablesPack("th", [{ rule: null, match: null, plan: tablePlan() }]),
    tablesPack("ti", [matchTable(["x"], tablePlan(), "xlsx")]),
    tablesPack("tj", [ruleTable(0, tablePlan({ fileImportable: false }))]),
    tablesPack("tk", [ruleTable(0, tablePlan({ join: { keys: ["k"], columns: ["x"] } }))]),
    tablesPack("tl", [ruleTable(0, tablePlan({ columns: [{ source: "a", name: "a", normalize: ["zz.none"] }] }))]),
    tablesPack("tm", [ruleTable(0, tablePlan({ columns: [{ source: "a", name: "a" }], column_case: "lower" }))]),
    tablesPack("tn", [ruleTable(0)], { ask: ["encoding"] }),
    tablesPack("to", [ruleTable(0, tablePlan({ geometryWithReference: { type: "code_join", source: "a", code: "x", column: "c" } }))]),
    tablesPack("tp", [ruleTable(0)], { detect: { columns: ["a"] } }),
    tablesPack("tq", []),
    // Automatic column assignment (columnPreset) is for one table
    tablesPack("ts", [ruleTable(0)], { columnPreset: { columns: [{ source: "A_1", name: "a", label: "a" }] } }),
    // Grouping rules only together with tables (not attached to a one-table scenario)
    scenarioPack("tr", { acquire: undefined, plan: tablePlan(), seriesRules: tableRules }),
])
console.warn = warn
result["load_scenario_tables"] = { ids: tablesLoaded.packs.map(p => p.manifest.id), failures: tablesLoaded.failures }
check("LoadPacks: disabled by whole-scenario (tables) combinations, rule and match, and the check of each plan",
    tablesLoaded.packs.map(p => p.manifest.id).join() === "ta,tb" && tablesLoaded.failures.length === 17)
// ---- LoadPacks: fields per kind of pack. A region can have anything; a language has words and value reading;
// a CRS pack has only srid (subdivisions and locateReference belong to a region); an import pack has only scenarios, distributors, reference data kinds and text translations; language and import packs have no bbox
const kindManifest = (id: string, kind: string, extra: Record<string, unknown> = {}) => ({ ...manifest(id), kind, ...extra })
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const kindLoaded = LoadPacks([
    { manifest: kindManifest("ka", "region"), pack: { encodings: ["latin1"], srid: { candidates: [] } } },
    { manifest: kindManifest("kb", "language"), pack: { encodings: ["latin1"], words: { totalRow: ["Total"] }, normalizers: undefined } },
    { manifest: kindManifest("kc", "language"), pack: { encodings: ["latin1"], basemaps: [] } },
    { manifest: kindManifest("kd", "language", { bbox: [0, 0, 1, 1] }), pack: { encodings: ["latin1"] } },
    { manifest: kindManifest("ke", "crs", { bbox: [0, 0, 1, 1] }), pack: { srid: { candidates: [] } } },
    { manifest: kindManifest("kf", "crs"), pack: { srid: { candidates: [], locateReference: "kf.boundary" } } },
    { manifest: kindManifest("kg", "crs"), pack: { srid: { candidates: [] }, encodings: ["latin1"] } },
    { manifest: kindManifest("kh", "import"), pack: { scenarioGroups: groupsOf("kh"), scenarios: [scenario("kh.a", { group: "kh.g" })], texts: {} } },
    { manifest: kindManifest("ki", "import"), pack: { scenarios: [], normalizers: [normalizer("ki.n")] } },
    { manifest: kindManifest("kj", "import"), pack: { scenarios: [], readers: [] } },
    { manifest: kindManifest("kk", "import", { bbox: [0, 0, 1, 1] }), pack: { scenarios: [] } },
])
console.warn = warn
result["load_kind"] = { ids: kindLoaded.packs.map(p => p.manifest.id), failures: kindLoaded.failures }
check("LoadPacks: fields per kind", kindLoaded.packs.map(p => p.manifest.id).join() === "ka,kb,ke,kh" && kindLoaded.failures.length === 7)

// ---- LoadPacks: checks of reference data kinds and geocoder declarations (use of kinds and column roles, column name shape, reference data of a geocoder,
// the matching fields and roles of levels, accuracy, code keys and scenarios, kinds referenced by range lists)
const refKind = (id: string, extra: Record<string, unknown> = {}) => ({ id, label: { en_US: id }, use: "geocode", columns: { key: "key_col", name: "name", geometry: "geom" }, ...extra })
const geocoder = (id: string, ns: string, extra: Record<string, unknown> = {}) => ({
    id, label: { en_US: id },
    levels: [{ id: `${ns}.area`, rank: "admin2", label: {} }, { id: `${ns}.point`, rank: "address", label: {} }],
    references: [{ kind: `${ns}.dict`, required: true }],
    dictionary: { reference: `${ns}.dict`, columns: ["key", "name"], base: { absent: ["key"] }, partition: { role: "key", where: { present: ["key"] } } },
    fields: ["key", "addr"],
    createParser: () => ({ partitions: () => [], hasPartition: () => true, addPartition: () => undefined, parse: () => ({ key: null, addr: null }) }),
    steps: [{ level: `${ns}.point`, reference: `${ns}.dict`, match: [["key", "key"]], point: "first", address: [{ field: "addr" }, "-"] }],
    ...extra,
})
const geocoderPack = (ns: string, g: Record<string, unknown> = {}, refs?: unknown[], more: Record<string, unknown> = {}) =>
    ({ manifest: manifest(ns), pack: { references: refs ?? [refKind(`${ns}.dict`)], geocoders: [geocoder(`${ns}.geo`, ns, g)], ...more } })
const step0 = (ns: string, extra: Record<string, unknown>) => ({ steps: [{ level: `${ns}.point`, reference: `${ns}.dict`, match: [["key", "key"]], point: "first", address: [{ field: "addr" }], ...extra }] })
const rangeColumns = { key: "key_col", name: "name", from: "hn_from", to: "hn_to", side: "side", geometry: "geom" }
const rangeStep = (ns: string, range: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    steps: [{
        level: `${ns}.point`, reference: `${ns}.dict`, match: [["key", "key"]], point: "range", address: [{ field: "addr" }],
        range: { number: "addr", from: "from", to: "to", side: "side", offset: 15, ...range }, ...extra,
    }],
})
const rangePack = (ns: string, g: Record<string, unknown>) => geocoderPack(ns, g, [refKind(`${ns}.dict`, { columns: rangeColumns })])
/** Boundary ns.base and the geocode kind ns.pt that uses its table. The scenario makes provides (default ns.base). */
const sameTablePack = (ns: string, plan: Record<string, unknown>, provides = `${ns}.base`) => geocoderPack(ns, {}, [
    refKind(`${ns}.dict`),
    { id: `${ns}.base`, label: { en_US: "b" }, use: "boundary", columns: { code: "c", geometry: "geom" } },
    refKind(`${ns}.pt`, { sameTableAs: `${ns}.base`, columns: { zip: "c", geometry: "geom" } }),
], {
    scenarioGroups: groupsOf(ns),
    scenarios: [scenario(`${ns}.a`, {
        group: `${ns}.g`, provides: { reference: provides },
        plan: { format: "shapefile", geometry: { type: "native", column: "geom", srid: 4269 }, defaultTable: `${ns}_t`, fileImportable: true, ...plan },
    })],
})
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const geocoderLoaded = LoadPacks([
    geocoderPack("ga"),
    geocoderPack("gb", {}, [refKind("gb.dict", { use: "other" })]),
    geocoderPack("gc", {}, [refKind("gc.dict", { columns: { key: "key col", geometry: "geom" } })]),
    geocoderPack("gd", {}, [refKind("gd.dict"), refKind("gd.area", { use: "boundary" })]),
    geocoderPack("ge", { references: [{ kind: "ge.dict", required: false }] }),
    geocoderPack("gf", step0("gf", { match: [["key", "nothing"]] })),
    geocoderPack("gg", step0("gg", { level: "gg.nothing" })),
    geocoderPack("gh", { fields: ["k", "addr"] }),
    geocoderPack("gi", {}, undefined, { scenarioGroups: groupsOf("gi"), scenarios: [scenario("gi.a", { group: "gi.g", provides: { reference: "gi.nothing" } })] }),
    geocoderPack("gj", {}, undefined, { codeKeys: [{ id: "gj.code", label: {}, normalize: () => null, keySql: "{value}", looksLike: () => false, reference: { boundary: "gj.dict" } }] }),
    geocoderPack("gk", {}, undefined, { scenarioGroups: groupsOf("gk"), scenarios: [scenario("gk.a", { group: "gk.g", acquire: acquire({ scopes: [{ id: "s", label: {}, pattern: "[0-9]+", list: { reference: "gk.dict", value: "nothing", label: ["name"] } }] }) })] }),
    geocoderPack("gl", { createParser: "not a function" }),
    geocoderPack("gm", step0("gm", { address: ["x".repeat(65)] })),
    geocoderPack("gn", { levels: [{ id: "gn.point", rank: "building", label: {} }] }),
    // Interpolation level (range): offset distance, roles, fields, current. A geocoder without a dictionary (gr) passes.
    rangePack("go", rangeStep("go", { offset: -1 })),
    rangePack("gp", rangeStep("gp", { offset: Number.NaN })),
    rangePack("gq", rangeStep("gq", { offset: 101 })),
    rangePack("gs", rangeStep("gs", { from: "nothing" })),
    rangePack("gt", rangeStep("gt", { number: "nothing" })),
    rangePack("gu", rangeStep("gu", {}, { current: { role: "key" } })),
    rangePack("gr", { ...rangeStep("gr", {}), dictionary: undefined }),
    // Same-table kinds (sameTableAs): use the boundary table in a geocode kind (gv passes); no target; 2 levels;
    // make that kind a provides; the target scenario does not create the columns of that kind
    sameTablePack("gv", { columns: [{ source: "C", name: "c", type: "text" }] }),
    geocoderPack("gw", {}, [refKind("gw.dict"), refKind("gw.pt", { sameTableAs: "gw.nothing" })]),
    geocoderPack("gx", {}, [refKind("gx.dict"), refKind("gx.a", { sameTableAs: "gx.dict" }), refKind("gx.b", { sameTableAs: "gx.a" })]),
    sameTablePack("gy", { columns: [{ source: "C", name: "c", type: "text" }] }, "gy.pt"),
    sameTablePack("gz", { columns: [{ source: "D", name: "d", type: "text" }] }),
])
console.warn = warn
result["load_geocoders"] = { ids: geocoderLoaded.packs.map(p => p.manifest.id), failures: geocoderLoaded.failures }
check("LoadPacks: disabled by reference data kinds and geocoder declarations",
    geocoderLoaded.packs.map(p => p.manifest.id).join() === "ga,gr,gv" && geocoderLoaded.failures.length === 23)
// ---- LoadPacks: geocoders using region masters and points in areas. hm passes (no dictionary, starts with a master, a surface level).
// Unknown master, unknown level, starts with a master but has a dictionary, a master level is not first or has current, a column that is not a master role, unknown point
const masterOf = (ns: string) => ({
    id: `${ns}.area`, label: { en_US: "area" }, levels: [{ id: "state", label: { en_US: "state" } }, { id: "county", label: { en_US: "county" } }],
    file: `data/masters/${ns}.jsonl`, source: { name: { en_US: ns }, license: "CC0", attribution: ns, asOf: "2020-01-01" },
})
const masterPack = (ns: string, g: Record<string, unknown> = {}, master: Record<string, unknown> = {}, step: Record<string, unknown> = {}) => geocoderPack(ns, {
    references: [{ master: `${ns}.area`, levels: ["state"], required: true, ...master }, { kind: `${ns}.dict`, required: false }],
    dictionary: undefined,
    steps: [
        { level: `${ns}.area`, reference: `${ns}.dict`, match: [["key", "key"]], point: "surface", address: [{ field: "addr" }] },
        { level: `${ns}.area`, reference: `${ns}.area`, match: [["key", "extra.usps"]], point: "first", address: [{ field: "addr" }], ...step },
    ],
    ...g,
}, undefined, { masters: [masterOf(ns)] })
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const masterGeocoderLoaded = LoadPacks([
    masterPack("hm"),
    masterPack("hn", {}, { master: "hn.nothing" }),
    masterPack("ho", {}, { levels: ["ward"] }),
    masterPack("hp", { dictionary: { reference: "hp.nothing", columns: ["key"], base: {}, partition: { role: "key", where: {} } } }),
    masterPack("hq", {}, {}, { point: "centroid" }),
    masterPack("hr", {}, {}, { current: { role: "code" } }),
    masterPack("hs", {}, {}, { match: [["key", "name"]] }),
    masterPack("ht", {}, {}, { point: "nowhere" }),
] as never)
console.warn = warn
result["load_master_geocoders"] = { ids: masterGeocoderLoaded.packs.map(p => p.manifest.id), failures: masterGeocoderLoaded.failures }
check("LoadPacks: disabled by geocoder declarations that use region masters",
    masterGeocoderLoaded.packs.map(p => p.manifest.id).join() === "hm" && masterGeocoderLoaded.failures.length === 7)

// ---- LoadPacks: basemaps made from masters. ja passes (states = union of counties, counties use the original boundary from z11, a point layer); jb uses the boundary scenario of ja
// and passes because its id differs from the basemap of ja. Others: unknown master, level, overlapping layer ids, the original boundary of a point layer, zoom, minzoom of the original boundary,
// a scenario that is not a boundary, a scenario without geometry, unknown scenario, core id, id of a pack read earlier, id of basemaps in the same pack, template location, unknown field,
// the id of basemaps of a pack read later equals a basemap made by an earlier pack, and a scenario with a required range whose values cannot be listed.
// prebuilt (jw has it and passes): http, an IP address, a port, not .json, a bad sha256, no bytes.
// variants (ja has them and passes): same id as the parent, id of variants of a pack read earlier, empty variants, basemaps of a pack read later with the same id as variants of an earlier pack
const shp = (columns: [string, string][]) => ({
    format: "shapefile", columns: columns.map(([source, name]) => ({ source, name, type: "text" })), geometry: { type: "native", column: "geom", srid: 4269 }, defaultTable: "t", fileImportable: true,
})
const genPack = (ns: string, b: Record<string, unknown> = {}, layer: Record<string, unknown> = {}, more: Record<string, unknown> = {}) => ({
    manifest: manifest(ns),
    pack: {
        masters: [masterOf(ns)],
        references: [{ id: `${ns}.county`, label: { en_US: "c" }, use: "boundary", columns: { code: "geoid", geometry: "geom" } }, { id: `${ns}.dict`, label: { en_US: "d" }, use: "code_map", columns: { code: "c", target_code: "t" } }],
        scenarioGroups: groupsOf(ns),
        scenarios: [
            scenario(`${ns}.county`, { group: `${ns}.g`, plan: shp([["GEOID", "geoid"]]), provides: { reference: `${ns}.county` } }),
            scenario(`${ns}.dict`, { group: `${ns}.g`, plan: shp([["C", "c"], ["T", "t"]]), provides: { reference: `${ns}.dict` } }),
            scenario(`${ns}.table`, { group: `${ns}.g`, plan: { ...shp([["GEOID", "geoid"]]), geometry: { type: "none" } }, provides: { reference: `${ns}.dict` } }),
            scenario(`${ns}.open`, {
                group: `${ns}.g`, acquire: acquire({ scopes: [{ id: "s", label: {}, pattern: "[0-9]{2}", required: true }] }), plan: shp([["GEOID", "geoid"]]), provides: { reference: `${ns}.county` },
            }),
        ],
        generatedBasemaps: [{
            id: `${ns}_blank`, label: { en_US: "blank" }, attribution: "a", style: `data/basemaps/${ns}_blank.json`,
            layers: [
                { id: "state", master: `${ns}.area`, level: "state", kind: "polygon", detail: { scenario: `${ns}.county` } },
                { id: "county", master: `${ns}.area`, level: "county", kind: "polygon", minzoom: 4, detail: { scenario: `${ns}.county` }, ...layer },
                { id: "label", master: `${ns}.area`, level: ["state", "county"], kind: "point" },
            ],
            ...b,
        }],
        ...more,
    },
})
console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")) }
const generatedLoaded = LoadPacks([
    genPack("ja", { variants: [{ id: "ja_blank_dark", label: { en_US: "blank (dark)" }, tone: "dark", style: "data/basemaps/ja_blank_dark.json" }] }),
    genPack("jb", { layers: [{ id: "county", master: "ja.area", level: "county", kind: "polygon", detail: { scenario: "ja.county", minzoom: 12 } }] }),
    genPack("jc", {}, { master: "jc.nothing" }),
    genPack("jd", {}, { level: ["county", "ward"] }),
    genPack("je", {}, { id: "state" }),
    genPack("jf", { layers: [{ id: "label", master: "jf.area", level: "state", kind: "point", detail: { scenario: "jf.county" } }] }),
    genPack("jg", {}, { maxzoom: 15 }),
    genPack("jh", {}, { minzoom: 12, detail: { scenario: "jh.county", minzoom: 11 } }),
    genPack("ji", {}, { detail: { scenario: "ji.dict" } }),
    genPack("jj", {}, { detail: { scenario: "jj.table" } }),
    genPack("jk", {}, { detail: { scenario: "jk.nothing" } }),
    genPack("jl", { id: "osm" }),
    genPack("jm", { id: "ja_blank" }),
    genPack("jn", {}, {}, { basemaps: [{ id: "jn_blank", label: { en_US: "x" }, type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] }] }),
    genPack("jo", { style: "data/styles/jo_blank.json" }),
    genPack("jp2", { sql: "SELECT 1" }),
    genPack("jr", {}, { detail: { scenario: "jr.open" } }),
    { manifest: manifest("jq"), pack: { basemaps: [{ id: "ja_blank", label: { en_US: "x" }, type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] }] } },
    genPack("js", { variants: [{ id: "js_blank", label: { en_US: "x" }, style: "data/basemaps/js_blank_dark.json" }] }),
    genPack("jt", { variants: [{ id: "ja_blank_dark", label: { en_US: "x" }, style: "data/basemaps/jt_blank_dark.json" }] }),
    genPack("ju", { variants: [] }),
    genPack("jw", { prebuilt: { url: "https://example.com/v1/jw_blank.json", sha256: "0".repeat(64), bytes: 1 } }),
    genPack("jx", { prebuilt: { url: "http://example.com/v1/jx_blank.json", sha256: "0".repeat(64), bytes: 1 } }),
    genPack("jy", { prebuilt: { url: "https://127.0.0.1/v1/jy_blank.json", sha256: "0".repeat(64), bytes: 1 } }),
    genPack("kc", { prebuilt: { url: "https://example.com:8443/v1/kc_blank.json", sha256: "0".repeat(64), bytes: 1 } }),
    genPack("jz", { prebuilt: { url: "https://example.com/v1/jz_blank.pmtiles", sha256: "0".repeat(64), bytes: 1 } }),
    genPack("ka", { prebuilt: { url: "https://example.com/v1/ka_blank.json", sha256: "x", bytes: 1 } }),
    genPack("kb", { prebuilt: { url: "https://example.com/v1/kb_blank.json", sha256: "0".repeat(64) } }),
    { manifest: manifest("jv"), pack: { basemaps: [{ id: "ja_blank_dark", label: { en_US: "x" }, type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] }] } },
] as never)
console.warn = warn
result["load_generated_basemaps"] = { ids: generatedLoaded.packs.map(p => p.manifest.id), failures: generatedLoaded.failures }
check("LoadPacks: disabled by declarations of basemaps built from masters",
    generatedLoaded.packs.map(p => p.manifest.id).join() === "ja,jb,jw" && generatedLoaded.failures.length === 26)
{
    const { GeneratedLayerZooms } = await import("kazamap-shared/plugin/types")
    const layers = generatedLoaded.packs[0].pack.generatedBasemaps![0].layers
    result["generated_layer_zooms"] = layers.map(l => ({ id: l.id, ...GeneratedLayerZooms(l) }))
    check("GeneratedLayerZooms: polygons and points with original boundaries go up to z14; original boundaries start at z11",
        JSON.stringify(result["generated_layer_zooms"]) === JSON.stringify([
            { id: "state", minzoom: 0, maxzoom: 14, detailMinzoom: 11 }, { id: "county", minzoom: 4, maxzoom: 14, detailMinzoom: 11 }, { id: "label", minzoom: 0, maxzoom: 14, detailMinzoom: null },
        ]))
}

// ---- style templates (CheckGeneratedBasemapStyle). Those that pass (source kazamap + GeoJSON of data/styles, external https), and those that fail:
// no kazamap, no layer that reads, not vector, url written, unknown source-layer, violating the data/styles rules (http of an external source)
{
    const { CheckGeneratedBasemapStyle } = await import("kazamap-shared/plugin/types")
    const def = { style: "data/basemaps/xx_blank.json", layers: [{ id: "state" }, { id: "label" }] } as Parameters<typeof CheckGeneratedBasemapStyle>[1]
    const style = (sources: Record<string, unknown>, layers: unknown[] = [{ id: "s", type: "fill", source: "kazamap", "source-layer": "state" }]) => ({ version: 8, sources, layers })
    const run = (raw: unknown) => CheckGeneratedBasemapStyle("xx", def, 100, raw, ["land.geojson"])
    const kz = { type: "vector" }
    result["generated_style"] = {
        ok: run(style({ kazamap: kz, land: { type: "geojson", data: "/basemaps/xx/land.geojson" }, hs: { type: "raster", tiles: ["https://example.com/{z}/{x}/{y}.png"] } }, [
            { id: "l", type: "fill", source: "land" }, { id: "s", type: "line", source: "kazamap", "source-layer": "state" }, { id: "t", type: "symbol", source: "kazamap", "source-layer": "label", layout: { "text-field": ["get", "name"] } },
        ])),
        no_source: run(style({ land: { type: "geojson", data: "/basemaps/xx/land.geojson" } }, [])),
        unused: run(style({ kazamap: kz, land: { type: "geojson", data: "/basemaps/xx/land.geojson" } }, [{ id: "l", type: "fill", source: "land" }])),
        raster: run(style({ kazamap: { type: "raster" } })),
        with_url: run(style({ kazamap: { type: "vector", url: "https://example.com/a.json" } })),
        with_tiles: run(style({ kazamap: { type: "vector", tiles: ["https://example.com/{z}/{x}/{y}.pbf"] } })),
        unknown_layer: run(style({ kazamap: kz }, [{ id: "r", type: "line", source: "kazamap", "source-layer": "road" }])),
        no_source_layer: run(style({ kazamap: kz }, [{ id: "r", type: "line", source: "kazamap" }])),
        http: run(style({ kazamap: kz, hs: { type: "raster", tiles: ["http://example.com/{z}/{x}/{y}.png"] } })),
    }
    const g = result["generated_style"] as Record<string, { error: string | null, urls: string[] }>
    check("CheckGeneratedBasemapStyle: a passing style returns its external URLs", g.ok.error === null && g.ok.urls.join() === "https://example.com/{z}/{x}/{y}.png")
    check("CheckGeneratedBasemapStyle: all others are rejected", Object.entries(g).filter(([k]) => k !== "ok").every(([, r]) => r.error !== null))
}

{
    const { ScenarioDownloads } = await import("kazamap-shared/ingest/scenarios")
    const ss = scenarioLoaded.packs.find(p => p.manifest.id === "ss")!.pack.scenarios![0] as Parameters<typeof ScenarioDownloads>[0]
    const urls = (scopes: Record<string, string[]>) => ScenarioDownloads(ss, scopes).map(d => `${d.url} ${d.entry}${d.part ? ` ${d.part}` : ""}`)
    result["scenario_templates"] = {
        none: urls({}),
        s: urls({ s: ["2"] }),
        // Values must have passed the pattern; the URL contains the value after encodeURIComponent
        c: urls({ c: ["a/b"] }),
        bad: (() => { try { return urls({ s: ["3"] }) } catch (e) { return (e as Error).message } })(),
    }
    const xx = scenarioLoaded.packs.find(p => p.manifest.id === "xx")!.pack.scenarios![0] as Parameters<typeof ScenarioDownloads>[0]
    const onlyUrls = (scopes: Record<string, string[]>) => ScenarioDownloads(xx, scopes).map(d => `${d.url} ${d.entry}`)
    result["scenario_templates_only"] = { none: onlyUrls({}), s2: onlyUrls({ s: ["2"] }), both: onlyUrls({ s: ["2", "1"] }) }
    check("only: templates are split per value", JSON.stringify(onlyUrls({})) === JSON.stringify(["https://example.com/v1/1.zip a_1.csv", "https://example.com/v2/2.zip b/2.csv"])
        && JSON.stringify(onlyUrls({ s: ["2"] })) === JSON.stringify(["https://example.com/v2/2.zip b/2.csv"]))
    // `*` of entry: kept as is in template expansion (matching is the preprocessing of import). Matching also crosses "/" (the second byte 0x5C of a Shift_JIS name
    // acts as a separator; a Japanese city name in A09 is read as "15210_\x8f/\x93..." by fflate's latin1 reading). Case-sensitive. "\" in a pattern is "/".
    const za = scenarioLoaded.packs.find(p => p.manifest.id === "za")!.pack.scenarios![0] as Parameters<typeof ScenarioDownloads>[0]
    const { MatchZipEntryPattern } = await import("kazamap-shared/ingest/zip")
    const sjisSplit = "A09-18_15_GML/shp_file/15210_\x8f/\x93\xfa\x92\xac\x8es.shp"
    const zipPaths = [
        "A09-18_15_GML/shp_file/15202_a.shp", sjisSplit, "A09-18_15_GML/shp_file/15202_a.dbf", "A09-18_15_GML/GeoJSON/15202_a.geojson",
        "other/A09-18_15_GML/shp_file/b.shp", "A09-18_15_GML/shp_file/c.SHP", "A09-18_15_GML/shp_file/d.shp.xml",
    ]
    result["scenario_entry_pattern"] = {
        downloads: ScenarioDownloads(za, { s: ["2"] }).map(d => `${d.url} ${d.entry}`),
        matched: MatchZipEntryPattern("A09-18_15_GML\\shp_file/*.shp", zipPaths),
        regex_chars: MatchZipEntryPattern("a.(b)+/*.shp", ["a.(b)+/x.shp", "aX(b)+/x.shp"]),
    }
    check("* in entry: matches across \"/\"; regular expression characters stay literal", JSON.stringify(MatchZipEntryPattern("A09-18_15_GML/shp_file/*.shp", zipPaths)) === JSON.stringify([zipPaths[0], sjisSplit])
        && JSON.stringify(MatchZipEntryPattern("a.(b)+/*.shp", ["a.(b)+/x.shp", "aX(b)+/x.shp"])) === JSON.stringify(["a.(b)+/x.shp"]))
}

if (failures.length) {
    console.error("[GOLDEN] failed:\n" + failures.map(f => `  - ${f}`).join("\n"))
    process.exit(1)
}
compareGolden(path.join(HERE, "plugins.golden.json"), result)
