// Golden test for the data layer of import step 3 (deciding the destination). Touches neither the DB nor DuckDB (only the pure functions of the web UI's multi_plan.ts, plan.ts and steps.ts;
// separated from preview.ts, which depends on DuckDB, by formats.ts).
//
// - table names: ASCII names (AsciiTableName, InitialTableName), zip name + number, a name equal to an existing table becomes name_1 (shadows)
// - coordinate system: rows that are not confirmed use the preread recommendation, estimated
// - Plan: per-input encoding guess, estimated, excluded_entries, columns missing in the destination become columns that are not imported
// - column differences: red and yellow of ExistingColumnsDiff and ExistingColumnsIssues
// - destination issues: where DestIssueSource and CollectTableIssues belong
// - Plan schema: estimated and excluded_entries are accepted and kept
//
//   cd api && npx tsx test/golden/import_dest.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "import_dest.golden.json")

const M = await import("../../../webui/src/views/main/import/multi_plan")
const P = await import("../../../webui/src/views/main/import/plan")
const S = await import("../../../webui/src/views/main/import/steps")
const { ImportPlanSchema } = await import("kazamap-shared/types/import")
type MultiState = import("../../../webui/src/views/main/import/multi_plan").MultiState
type MultiGroup = import("../../../webui/src/views/main/import/multi_plan").MultiGroup
type ImportFormState = import("../../../webui/src/views/main/import/plan").ImportFormState
type SeriesFile = import("kazamap-shared/ingest/series").SeriesFile
type TableListItem = import("kazamap-shared/types/tables").TableListItem

const result: Record<string, unknown> = {}

// ---------------------------------------------------------------- table names
result["01 ASCII names"] = Object.fromEntries(["shelter_避難所", "避難所", "13_避難所", "5339", "ParkArea", "Ｓｃｈｏｏｌ（学校）", "kz_point", "café", "P05-22_13"]
    .map(n => [n, { ascii: P.AsciiTableName(n), initial: P.InitialTableName(`${n}.zip`) }]))

const shp = (p: string, over: Partial<NonNullable<SeriesFile["content"]>> = {}): SeriesFile =>
    ({ path: p, format: "shapefile", content: { shape: "point", columns: ["OGC_FID", "name"], srid: 6668, ...over } })
/** List right after opening a zip (all one table named after the zip) */
const initial = (filename: string, inputs: string[]): MultiState =>
    M.InitialMultiState("entries", inputs.map(name => ({ name, label: name, featureCount: null })), "shapefile", filename)
const series = (filename: string, files: SeriesFile[], taken: string[] = []) => {
    const r = M.SeriesMultiTables(initial(filename, files.map(f => f.path)), files, filename, true, n => taken.includes(n))
    return r.state.tables.map(t => ({ table: t.table, shadows: t.shadows ?? null, files: r.state.rows.filter(x => x.tableId === t.id).map(x => x.input) }))
}
result["02 names of the first grouping"] = {
    // A Japanese name keeps only its ASCII part; if no ASCII is left, zip name + number
    japanese: series("ikiiki_gis.zip", [shp("shelter_避難所.shp"), shp("避難所.shp", { columns: ["x"] }), shp("公園.shp", { columns: ["y"] }), shp("2024/学校.shp", { columns: ["z"] })]),
    // If the zip name is Japanese too, table_1
    japanese_zip: series("いきいき.zip", [shp("避難所.shp"), shp("公園.shp", { columns: ["y"] })]),
    // A name of only digits also becomes zip name + number
    digits: series("mesh.zip", [shp("533945.shp"), shp("533946.shp")]),
    // A name equal to an existing table becomes name_1 (park_2 if park_1 exists). Numbers for names with no ASCII left also avoid existing names.
    existing: series("ikiiki_gis.zip", [shp("park.shp"), shp("road.shp", { columns: ["r"] }), shp("避難所.shp", { columns: ["s"] })], ["park", "road", "road_1", "ikiiki_gis_1"]),
}
const two = M.SeriesMultiTables(initial("a.zip", ["park.shp", "school.shp"]), [shp("park.shp"), shp("school.shp", { columns: ["s"] })], "a.zip", true).state
result["03 names when moving a file to a new table"] = {
    // _2 when it overlaps another new table, _1 when it overlaps an existing table
    same_new: M.MultiNewTableName(two, "x/park.shp", "shapefile", "a.zip"),
    existing: M.MultiNewTableName(two, "shelter.shp", "shapefile", "a.zip", n => n === "shelter"),
    japanese: M.MultiNewTableName(two, "避難所.shp", "shapefile", "a.zip", n => n === "a_1"),
    free_existing: M.FreeMultiTableName(two, "new_table", n => ["new_table", "new_table_1"].includes(n)),
    free_new: M.FreeMultiTableName(two, "park"),
    taken_of: [M.TakenTableNameOf([{ table_schema: "public", table_name: "park" }], "public")("park"), M.TakenTableNameOf([{ table_schema: "other", table_name: "park" }], "public")("park")],
}

// ---------------------------------------------------------------- coordinate system
const probes = new Map([
    ["埼玉県_点.shp", { srid: null, shape: "point", failed: false, bbox: null, recommended: 6677 }],
    ["known.shp", { srid: 6668, shape: "point", failed: false, bbox: null, recommended: null }],
])
const row = (input: string, srid = "", sridConfirmed = false) => ({ input, checked: true, tableId: "t1", srid, sridConfirmed })
const sridOf = (r: ReturnType<typeof row>, geometry: { srid: string, sridConfirmed?: boolean }, previewing: string | null) =>
    M.MultiSridOf(r, { probes: probes as never, geometry: { mode: "native", ...geometry }, previewing })
result["04 coordinate system of a row"] = {
    // Rows on screen: even if the screen's guess (zone 1) is set, an unconfirmed row uses the preread recommendation (zone 9)
    shown_unconfirmed: sridOf(row("埼玉県_点.shp"), { srid: "6669" }, "埼玉県_点.shp"),
    shown_confirmed: sridOf(row("埼玉県_点.shp"), { srid: "6669", sridConfirmed: true }, "埼玉県_点.shp"),
    other_unconfirmed: sridOf(row("埼玉県_点.shp", "6669"), { srid: "" }, null),
    other_confirmed: sridOf(row("埼玉県_点.shp", "6669", true), { srid: "" }, null),
    known: sridOf(row("known.shp"), { srid: "" }, null),
}

// ---------------------------------------------------------------- Plan (MultiGroups)
const form = (over: Partial<ImportFormState> = {}): ImportFormState => ({
    format: "csv", encoding: null, sheet: null, range: "", header_rows: "", exclude_rows: [], entry: null, layer: null,
    geometry: { mode: "none", x: null, y: null, source: null, srid: "", sridConfirmed: false, column: "geom", code: P.DefaultCodeJoinKind(), to4326: true },
    columns: [], lookups: [], schema: "public", create_schema: false, table: "a", table_mode: "plain", if_exists: "error", fit_columns: false,
    key_columns: [], conflict_key: null, schedule: { enabled: false, pattern: "0 3 * * *" }, reference: null, transform: "",
    ...over,
} as ImportFormState)
const facts: Record<string, { columns: { name: string, type: string }[] }> = {
    "a.csv": { columns: [{ name: "code", type: "VARCHAR" }, { name: "name", type: "VARCHAR" }, { name: "capacity", type: "BIGINT" }] },
    "b.csv": { columns: [{ name: "code", type: "VARCHAR" }, { name: "name", type: "VARCHAR" }, { name: "capacity", type: "BIGINT" }] },
    "c.csv": { columns: [{ name: "code", type: "VARCHAR" }, { name: "name", type: "VARCHAR" }] },
    "d.csv": { columns: [{ name: "name", type: "VARCHAR" }] },
    "e.csv": { columns: [{ name: "x", type: "VARCHAR" }, { name: "y", type: "VARCHAR" }] },
}
const encodings: Record<string, string> = { "a.csv": "utf-8", "b.csv": "shift_jis" }
const tableList = [
    { uid: "u_shelter", table_schema: "public", table_name: "shelter", type: "kazamap", table_type: "table", geom_columns: [{ name: "geom", geom_type: "Point", srid: 4326, dims: 2, srid_sampled: false }] },
    { uid: "u_hist", table_schema: "public", table_name: "hist", type: "kazamap", table_type: "table", geom_columns: [] },
    { uid: "u_hist_live", table_schema: "public", table_name: "hist_live", type: "kazamap", table_type: "mview", geom_columns: [] },
    { uid: "u_ext", table_schema: "ext", table_name: "ext_t", type: "external", table_type: "table", geom_columns: [] },
] as unknown as TableListItem[]
const existingTables = M.MultiExistingTables(tableList, { schemas: ["public"], default_schema: "public" } as never)
const destColumns: Record<string, { name: string, type: string, not_null: boolean, default: string | null }[]> = {
    u_shelter: [{ name: "code", type: "text", not_null: false, default: null }, { name: "name", type: "text", not_null: false, default: null }],
    u_hist: [{ name: "code", type: "text", not_null: true, default: null }, { name: "name", type: "text", not_null: false, default: null }],
    u_ext: [{ name: "code", type: "text", not_null: false, default: null }, { name: "kanri_no", type: "integer", not_null: true, default: null }],
}
const groups = (state: MultiState, over: Partial<ImportFormState> = {}) => M.MultiGroups({
    state, form: form(over), autoEncodingOf: i => encodings[i] ?? null, filename: "x.zip", snake: true, keepLabels: true, urlSource: null,
    tables: tableList, existingTables, keyDefaults: new Map(), nativeSridOf: () => null, probes: null, previewing: null, sourceUid: false, uidOf: () => false,
    destColumnsOf: uid => destColumns[uid] as never ?? null, factsOf: i => facts[i] ?? null,
})
const csvState = (tables: MultiState["tables"], rows: [string, string, boolean?][]): MultiState => ({
    kind: "entries", keys: {}, tables, rows: rows.map(([input, tableId, checked]) => ({ input, tableId, checked: checked ?? true, srid: "" })),
})
const table = (id: string, over: Partial<MultiState["tables"][number]> = {}): MultiState["tables"][number] =>
    ({ id, dest: "new", table: id, schema: null, createSchema: false, existing: null, override: null, ...over })
const planOf = (g: MultiGroup) => ({ problem: g.problem, excluded: g.excluded, noSrid: g.noSrid, plan: g.plan })
result["05 filling the Plan by estimation"] = {
    // Grouped table: the per-input encoding guess goes to input_reads (not replaced by the result of another input), and removed files go to excluded_entries
    merged: groups(csvState([table("t1")], [["a.csv", "t1"], ["b.csv", "t1"], ["c.csv", "t1", false]])).map(planOf),
    // One input: only that input's guess (no guess for c.csv -> not written)
    single: groups(csvState([table("t1"), table("t2")], [["b.csv", "t1"], ["c.csv", "t2"]])).map(planOf),
    // An encoding the user chose (file only, table) gets no estimated flag
    chosen: groups({ ...csvState([table("t1")], [["a.csv", "t1"], ["b.csv", "t1"]]), rows: [{ input: "a.csv", tableId: "t1", checked: true, srid: "", reads: { encoding: "utf-8" } }, { input: "b.csv", tableId: "t1", checked: true, srid: "" }] }).map(planOf),
    table_chosen: groups(csvState([table("t1", { override: { encoding: "windows-31j" } })], [["a.csv", "t1"], ["b.csv", "t1"]])).map(planOf),
}
result["06 columns missing in the destination"] = {
    // Append: capacity is not in shelter -> a column that is not imported (include: false)
    append: groups(csvState([table("t1", { dest: "append", existing: "public\u0000shelter" })], [["a.csv", "t1"]])).map(planOf),
    // Replace (no kz_uid) adds, so nothing is dropped
    replace: groups(csvState([table("t1", { dest: "replace", existing: "public\u0000shelter" })], [["a.csv", "t1"]])).map(planOf),
    // Append with fit_columns also adds
    fit: groups(csvState([table("t1", { dest: "append", existing: "public\u0000shelter", override: { fit_columns: true } })], [["a.csv", "t1"]])).map(planOf),
    // External table: it does not add, so columns are dropped
    external: groups(csvState([table("t1", { dest: "append", existing: "ext\u0000ext_t" })], [["a.csv", "t1"]])).map(planOf),
    // Columns used as the key of a table that keeps history are not dropped
    history_key: groups({ ...csvState([table("t1", { dest: "append", existing: "public\u0000hist" })], [["a.csv", "t1"]]), keys: { "public\u0000hist": ["capacity"] } }).map(planOf),
}

// ---------------------------------------------------------------- red and yellow of column differences
const diff = (g: Pick<MultiGroup, "plan" | "usesUid" | "external" | "excluded">, inputs: string[], dest: string, trigger = false) => {
    const d = M.ExistingColumnsDiff(g, inputs.map(i => facts[i] ?? null), destColumns[dest], true, { trigger })
    return { diff: d, issues: M.ExistingColumnsIssues(d, g.external) }
}
const appendTo = (dest: string, existing: string, inputs: string[], over: Partial<MultiState["tables"][number]> = {}, keys: Record<string, string[]> = {}) =>
    groups({ ...csvState([table("t1", { dest: "append", existing, ...over })], inputs.map(i => [i, "t1"])), keys })[0]
result["07 column differences"] = {
    // Decided as a column that is not imported (yellow)
    excluded: diff(appendTo("u_shelter", "public\u0000shelter", ["a.csv"]), ["a.csv"], "u_shelter"),
    // Added by replace (yellow)
    added: diff(groups(csvState([table("t1", { dest: "replace", existing: "public\u0000shelter" })], [["a.csv", "t1"]]))[0], ["a.csv"], "u_shelter"),
    // A key column cannot be dropped (red). The NOT NULL column code without a default is in the file, so it is not counted.
    unexcludable: diff(appendTo("u_hist", "public\u0000hist", ["a.csv"], {}, { "public\u0000hist": ["capacity"] }), ["a.csv"], "u_hist"),
    // External table: the non-nullable column kanri_no is not in the file (red); a trigger gives yellow
    required: diff(appendTo("u_ext", "ext\u0000ext_t", ["c.csv"]), ["c.csv"], "u_ext"),
    required_trigger: diff(appendTo("u_ext", "ext\u0000ext_t", ["c.csv"]), ["c.csv"], "u_ext", true),
    // Counted for kazamap tables too (code of hist is NOT NULL without a default)
    required_kazamap: diff(appendTo("u_hist", "public\u0000hist", ["d.csv"], {}, { "public\u0000hist": ["name"] }), ["d.csv"], "u_hist"),
    // No column matches at all (only those decided as not imported; red)
    no_match: diff(appendTo("u_shelter", "public\u0000shelter", ["e.csv"]), ["e.csv"], "u_shelter"),
}

// ---------------------------------------------------------------- destination issues (DestIssueSource, CollectTableIssues)
type Ctx = Parameters<typeof M.DestIssueSource>[1]
const ctx = (over: Partial<Ctx> = {}): Ctx => ({
    stop: null, formatOf: () => "csv", factsOf: i => (facts[i] ? { shape: null, ...facts[i] } : null), encodingOpen: () => false, sridOpen: () => false, pending: null,
    existing: undefined, tableColumns: null, compareColumns: true, fileSrids: [], snake: true, ...over,
})
const merged = groups(csvState([table("t1")], [["a.csv", "t1"], ["c.csv", "t1"]]))[0]
const shapeGroup = (existing?: string): MultiGroup => (g => ({ ...g, plan: { ...g.plan, geometry: { type: "native" } } as never }))(
    groups(csvState([table("t1", existing ? { dest: "append", existing } : {})], [["a.csv", "t1"], ["b.csv", "t1"]]))[0])
const shapes: Record<string, string> = { "a.csv": "point", "b.csv": "polygon" }
const collect = (sources: ReturnType<typeof M.DestIssueSource>[]) => {
    const r = S.CollectTableIssues(sources)
    return {
        issues: r.issues.map(i => ({ code: i.code, level: i.level, owner: i.owner, tab: i.tab, ...i.input ? { input: i.input } : {}, ...i.file ? { file: i.file } : {}, ...i.detail ? { detail: i.detail } : {} })),
        of_file_a: r.ofFile("a.csv").map(i => i.code),
        of_table_t1: r.ofTable("t1").map(i => i.code),
    }
}
result["08 destination issues"] = {
    // A column missing from some of the grouped files (yellow per file); the encoding red and the coordinate system yellow belong to the file
    columns_gap: collect([M.DestIssueSource({ ...merged, noSrid: ["c.csv"] }, ctx({ encodingOpen: i => i === "a.csv", sridOpen: i => i === "a.csv" }))]),
    // Files of different formats into one new table (red)
    format_mixed: collect([M.DestIssueSource(merged, ctx({ formatOf: i => i === "a.csv" ? "csv" : "tsv" }))]),
    // Mixed geometry types: yellow for a new table; a different type into a typed column of an existing table is red
    shape_new: collect([M.DestIssueSource(shapeGroup(), ctx({ factsOf: i => ({ shape: shapes[i], ...facts[i] }) }))]),
    shape_existing: collect([M.DestIssueSource(shapeGroup("public\u0000shelter"), ctx({
        factsOf: i => ({ shape: shapes[i], ...facts[i] }), existing: existingTables.find(t => t.table === "shelter"), tableColumns: destColumns.u_shelter,
    }))]),
    // Column differences (yellow for columns that are not imported)
    existing: collect([M.DestIssueSource(appendTo("u_shelter", "public\u0000shelter", ["a.csv"]), ctx({ existing: existingTables.find(t => t.table === "shelter"), tableColumns: destColumns.u_shelter }))]),
}

// ---------------------------------------------------------------- Plan schema
const parsed = ImportPlanSchema.safeParse({
    version: 1, kind: "table", format: "csv",
    source: { type: "upload", filename: "x.zip", entries: ["a.csv", "b.csv"], excluded_entries: ["c.csv"] },
    target: { schema: "public", table: "a" }, geometry: { type: "none" },
    estimated: { encoding: true, srid: true, columns: ["capacity"] },
})
const bad = ImportPlanSchema.safeParse({
    version: 1, kind: "table", format: "csv", source: { type: "upload", filename: "x.csv" }, target: { schema: "public", table: "a" }, geometry: { type: "none" }, estimated: { srid: false, other: true },
})
result["09 estimated and excluded_entries of the Plan"] = {
    ok: parsed.success ? { estimated: (parsed.data as { estimated?: unknown }).estimated, excluded_entries: (parsed.data.source as { excluded_entries?: unknown }).excluded_entries } : parsed.error.issues,
    bad: bad.success ? "ok" : bad.error.issues.map(i => `${i.path.join(".")}: ${i.code}`),
}

compareGolden(GOLDEN_PATH, result)
