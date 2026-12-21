// Golden test for the first sorting step of import. Touches neither DB nor DuckDB (only pure functions of shared/ingest/series.ts).
//
// - GroupImportSeries: name series (same name in different directories, differing digits, differing non-digits), uniformity of contents (format, geometry, columns, datum),
//   how rules apply (glob, regex, series: null, exclude), default table name (drop only the changing digits; _2 on collision)
// - ImportSeriesFolds: how step 2 folds (folder / series)
// - ImportSeriesRulesSchema: validation of the definition file
//
//   cd api && npx tsx test/golden/series.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "series.golden.json")

const { GroupImportSeries, HasNestedQuantifier, ImportSeriesFolds, ImportSeriesRulesSchema, MatchSeriesGlob } = await import("kazamap-shared/ingest/series")
type SeriesFile = import("kazamap-shared/ingest/series").SeriesFile
type SeriesOptions = import("kazamap-shared/ingest/series").SeriesOptions

const result: Record<string, unknown> = {}

/** Files with the same contents (format, geometry, columns, datum). */
const shp = (p: string, over: Partial<NonNullable<SeriesFile["content"]>> = {}): SeriesFile =>
    ({ path: p, format: "shapefile", content: { shape: "polygon", columns: ["OGC_FID", "name", "code"], srid: 6668, ...over } })
const run = (files: SeriesFile[], options?: SeriesOptions) => {
    const r = GroupImportSeries(files, options)
    return { groups: r.groups.map(g => ({ name: g.name, files: g.files, rule: g.rule, uniform: g.uniform })), excluded: r.excluded, fold: r.fold }
}
const prefs = (f: (code: string) => string) => ["01", "13", "47"].map(f)

result.scenes = {
    // Scenario from the scenes_shp5.zip fixture: the same name in different directories is one; the others are 1 file = 1 table
    shp5: run([
        shp("2024/shelter.shp", { shape: "point" }), shp("2025/shelter.shp", { shape: "point" }),
        shp("school.shp", { shape: "point", columns: ["OGC_FID", "名称"] }), shp("noprj/park.shp", { srid: null }),
        shp("jgd2000/road.shp", { shape: "line", columns: ["OGC_FID", "rdctg"], srid: 4612 }),
    ]),
    // PLATEAU-like: the same name in a folder per municipality code
    plateau_dirs: run([shp("13101/bldg.shp"), shp("13102/bldg.shp"), shp("13101/road.shp", { shape: "line" }), shp("13102/road.shp", { shape: "line" })]),
    // Per prefecture (digits that do not change = the version year are kept)
    p05: run(prefs(c => `P05-22_${c}.shp`).map(p => shp(p, { shape: "point" }))),
    a16: run(prefs(c => `A16-20_${c}_DID.shp`).map(p => shp(p))),
    mesh_1km: run(prefs(c => `1km_mesh_2024_${c}.shp`).map(p => shp(p))),
    p11_dirs: run(prefs(c => `P11-22_${c}_SHP/P11-22_${c}.shp`).map(p => shp(p, { shape: "point" }))),
    // Per mesh
    l03b: run(["5339", "5340", "5439"].map(m => shp(`L03-b-21_${m}.shp`))),
    // Only digits differ (number, year)
    numbered: run([shp("bldg_01.shp"), shp("bldg_02.shp"), shp("bldg_10.shp")]),
    yearly: run([shp("2024_shelter.shp"), shp("2025_shelter.shp")]),
    // Differing non-digits mean different series
    n02: run([shp("N02-25_RailroadSection.shp", { shape: "line" }), shp("N02-25_Station.shp", { shape: "line" })]),
    code_prefix: run([shp("13101_bldg.shp"), shp("13101_road.shp")]),
    // US: per state is one; county and zcta520 are separate
    us: run([
        shp("tl_2026_01_tract.shp"), shp("tl_2026_02_tract.shp"),
        shp("tl_2026_us_county.shp", { columns: ["GEOID", "NAME"] }), shp("tl_2026_us_zcta520.shp", { columns: ["ZCTA5CE20"] }),
    ]),
    // Digits denote a class (10 / 20 of A31a): automatically they merge into one (split manually in step 4 or with rules)
    a31a_auto: run([shp("A31a-10-25_8301_1.shp"), shp("A31a-20-25_8301_1.shp")]),
    // Name is only digits: the table name is the caller's default (null)
    digits_only: run([shp("533945.shp"), shp("533946.shp")]),
    // Case differences (zips made on Windows) are the same series
    case_mixed: run([shp("Bldg_01.SHP"), shp("bldg_02.shp")]),
}

result.content = {
    // The same series is split when columns differ (a name collision gets _2)
    columns_differ: run([shp("bldg_01.shp"), shp("bldg_02.shp", { columns: ["OGC_FID", "name"] }), shp("bldg_03.shp")]),
    // Column order does not matter
    columns_order: run([shp("bldg_01.shp", { columns: ["code", "name", "OGC_FID"] }), shp("bldg_02.shp")]),
    // Split when the geometry type differs
    shape_differ: run([shp("x_1.shp"), shp("x_2.shp", { shape: "point" })]),
    // Split when the datum differs (conversion to 4326 is OFF); merged when ON (data split by Plane Rectangular zones across the country)
    srid_differ: run([shp("zone_09/bldg.shp", { srid: 6677 }), shp("zone_10/bldg.shp", { srid: 6678 })]),
    srid_merge: run([shp("zone_09/bldg.shp", { srid: 6677 }), shp("zone_10/bldg.shp", { srid: 6678 })], { mergeSrid: true }),
    // Split when the format differs (even with the same name)
    format_differ: run([shp("a/points.shp"), { path: "b/points.csv", format: "csv", content: { shape: null, columns: ["x", "y"], srid: null } }]),
    // A file with unknown contents (unreadable) joins the group of the series with the same name (uniform: false)
    unknown: run([shp("bldg_01.shp"), { path: "bldg_02.shp", format: "shapefile", content: null }, shp("bldg_03.shp")]),
    // A file whose reading is undecided (character encoding; column names garble and look different) joins the same group
    doubtful: run([shp("bldg_01.shp"), shp("bldg_02.shp", { columns: ["OGC_FID", "\u8b5d\u8c8a"] }), shp("bldg_03.shp")].map(f => f.path === "bldg_02.shp" ? { ...f, doubtful: true } : f)),
    // Among groups split by contents, it goes to the largest one (the earlier group when sizes tie)
    unknown_largest: run([
        shp("bldg_01.shp", { columns: ["a"] }), shp("bldg_02.shp"), shp("bldg_03.shp"),
        { path: "bldg_04.shp", format: "shapefile", content: null },
        shp("road_1.shp", { columns: ["a"] }), shp("road_2.shp"), { path: "road_3.shp", format: "shapefile", content: null },
    ]),
    // With no group of known contents, the unknown ones form one group (different name series stay separate)
    unknown_only: run([
        { path: "bldg_01.shp", format: "shapefile", content: null }, { path: "bldg_02.shp", format: "shapefile", content: null },
        { path: "road.shp", format: "shapefile", content: null },
    ]),
    // Not included when the format differs
    unknown_format: run([shp("points_1.shp"), { path: "points_2.csv", format: "csv", content: null }]),
}

const rules = ImportSeriesRulesSchema.parse({
    version: 1,
    fold: "folder",
    exclude: ["__MACOSX/**", "**/*.txt"],
    groups: [
        { match: "*/bldg.shp", series: "bldg" },
        { match_re: "^A31a-(\\d+)-\\d+_(\\d+)_.+\\.shp$", series: "a31a_{1}" },
        { match: "**/readme_*.csv", series: null },
    ],
})
result.rules = {
    // glob series: merged even if contents do not match (uniform: false)
    glob: run([shp("13101/bldg.shp"), shp("13102/bldg.shp", { columns: ["OGC_FID", "name"] }), shp("bldg.shp")], { rules }),
    // Per class by a regex capture
    regex: run([shp("A31a-10-25_8301_1.shp"), shp("A31a-20-25_8301_1.shp"), shp("A31a-10-25_8302_1.shp"), shp("A31a-20-25_8302_1.shp")], { rules }),
    // series: null does not merge (even names that would be one automatically)
    single: run([
        { path: "doc/readme_01.csv", format: "csv", content: { shape: null, columns: ["a"], srid: null } },
        { path: "doc/readme_02.csv", format: "csv", content: { shape: null, columns: ["a"], srid: null } },
    ], { rules }),
    // A rule series is split too when the format differs
    format_differ: run([shp("a/bldg.shp"), { path: "b/bldg.shp", format: "csv", content: null }], { rules }),
    // Anything no rule matches is automatic
    fallthrough: run([shp("13101/bldg.shp"), shp("13102/bldg.shp"), shp("road_1.shp"), shp("road_2.shp")], { rules }),
    exclude: run([shp("data/x.shp"), { path: "data/notes.txt", format: "csv", content: null }, { path: "__MACOSX/data/._x.shp", format: "shapefile", content: null }], { rules }),
}

result.glob = Object.fromEntries([
    ["*/bldg.shp", "13101/bldg.shp"], ["*/bldg.shp", "a/b/bldg.shp"], ["*/bldg.shp", "bldg.shp"],
    ["bldg.shp", "a/b/BLDG.SHP"], ["**/*.txt", "readme.txt"], ["**/*.txt", "a/b/readme.txt"], ["__MACOSX/**", "__MACOSX/a/._x.shp"],
    ["data/?.shp", "data/x.shp"], ["data/?.shp", "data/xy.shp"], ["a/**/c.shp", "a/c.shp"], ["a/**/c.shp", "a/b/b2/c.shp"],
].map(([g, p]) => [`${g} ${p}`, MatchSeriesGlob(g, p)]))

const foldFiles = [shp("2024/shelter.shp"), shp("2025/shelter.shp"), shp("2024/park.shp", { shape: "point" }), shp("2025/park.shp", { columns: ["x"] }), shp("school.shp")]
const folded = GroupImportSeries(foldFiles)
result.folds = {
    series: ImportSeriesFolds(foldFiles.map(f => f.path), folded, "series").map(f => ({ label: f.label, files: f.files })),
    folder: ImportSeriesFolds(foldFiles.map(f => f.path), folded, "folder").map(f => ({ label: f.label, files: f.files })),
}

const check = (v: unknown) => { const r = ImportSeriesRulesSchema.safeParse(v); return r.success ? "ok" : r.error.issues.map(i => `${i.path.join(".")}: ${i.message}`) }
result.schema = {
    minimal: check({ version: 1 }),
    bad_version: check({ version: 2 }),
    unknown_key: check({ version: 1, columns: [] }),
    bad_fold: check({ version: 1, fold: "tree" }),
    both_match: check({ version: 1, groups: [{ match: "*.shp", match_re: ".*", series: "x" }] }),
    bad_regex: check({ version: 1, groups: [{ match_re: "(", series: "x" }] }),
    long_pattern: check({ version: 1, groups: [{ match: "a".repeat(257), series: "x" }] }),
    empty_series: check({ version: 1, groups: [{ match: "*.shp", series: "" }] }),
    nested_quantifier: check({ version: 1, groups: [{ match_re: "(a+)+", series: "x" }] }),
}

// Nested repetition (a representative ReDoS shape)
result.nested_quantifier = Object.fromEntries([
    "(a+)+", "(\\d*)*", "(x+){2,}", "((ab)*c)+", "(?:[a-z]+_)*x", "(a{2,5})+",
    "P05-\\d+_(.*)\\.shp", "(a+)?", "(a+){3}", "[(+)]+", "\\(a+\\)+", "(abc)+", "(a{0,1})+", "N03-(\\d{4})(\\d{2})",
].map(p => [p, HasNestedQuantifier(p)]))

compareGolden(GOLDEN_PATH, result)
