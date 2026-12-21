// Golden test for matching to an existing table by alias (MatchImportAliases and ImportAliasKey in shared/ingest/labels.ts).
// Uses no DB (runs regardless of packs; golden:common).
//
// - normalization: NFKC (full-width/half-width), consecutive spaces become one, leading/trailing spaces, cut at 128 characters
// - match / no match: a column name match wins; manually re-set columns (fixed) are not matched; columns without a display name
// - ambiguity: one name matches two columns; two columns match one column; the target is already used by a column that matched by name
// - glossary (BuildImportGlossary): only display names that are equal, contain or are contained; how a translation is chosen (destination schema -> count); order; limit
//
//   cd api && npx tsx test/golden/import_aliases.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "import_aliases.golden.json")

const { BuildImportGlossary, ImportAliasKey, MatchImportAliases, ToImportLabel } = await import("kazamap-shared/ingest/labels")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}
const match = (incoming: { source: string, name: string, fixed?: boolean }[], dest: { name: string, display_name?: string | null }[]) =>
    Object.fromEntries(MatchImportAliases(incoming, dest))

// ---- 1. normalization
const long = "あ".repeat(130)
result["01 normalization"] = {
    "full-width alphanumerics and spaces": ImportAliasKey("　ＡＢＣ　１２３　"),
    "consecutive spaces": ImportAliasKey("樹  高\t（m）"),
    "half-width katakana": ImportAliasKey("ｼﾞｭｺｳ"),
    "empty": ImportAliasKey("   "),
    "length of a long name": ImportAliasKey(long)?.length,
}
check("01 an alias written (cut at 128 characters) and the original name have the same key", ImportAliasKey(ToImportLabel(long)!) === ImportAliasKey(long))

// ---- 2. match / no match
const DEST = [
    { name: "tree_height", display_name: "樹高" },
    { name: "memo", display_name: "メモ（備考）" },
    { name: "name", display_name: null },
    { name: "code", display_name: "ＣＯＤＥ" },
]
result["02 match"] = {
    "matches by alias": match([{ source: "樹高", name: "樹高" }], DEST),
    "full-width and space variations": match([{ source: " メモ(備考) ", name: "メモ_備考" }, { source: "CODE", name: "code_1" }], DEST),
    "not matched when the column name is the same (kept as is)": match([{ source: "Name", name: "name" }], DEST),
    "not matched for a manually re-set column": match([{ source: "樹高", name: "height", fixed: true }], DEST),
    "not matched to a column without a display name": match([{ source: "名前", name: "名前" }], DEST),
    "case is not normalized": match([{ source: "code", name: "code_x" }], DEST),
}
check("02 matches by alias", result["02 match"] && (result["02 match"] as any)["matches by alias"]["樹高"] === "tree_height")

// ---- 3. ambiguity
result["03 ambiguity"] = {
    "one name matches two columns": match([{ source: "高さ", name: "高さ" }], [{ name: "h1", display_name: "高さ" }, { name: "h2", display_name: "高さ " }]),
    "two columns match one column": match([{ source: "樹高", name: "樹高" }, { source: "樹高 ", name: "樹高_2" }], DEST),
    "the target is already used by a column matched by name": match([{ source: "樹高", name: "樹高" }, { source: "TreeHeight", name: "tree_height" }], DEST),
    "other columns still match": match([{ source: "樹高", name: "樹高" }, { source: "樹高 ", name: "樹高_2" }, { source: "メモ（備考）", name: "メモ_備考" }], DEST),
}
check("03 ambiguous names are not matched", Object.keys((result["03 ambiguity"] as any)["one name matches two columns"]).length === 0
    && Object.keys((result["03 ambiguity"] as any)["two columns match one column"]).length === 0
    && Object.keys((result["03 ambiguity"] as any)["the target is already used by a column matched by name"]).length === 0)

// ---- 4. glossary
const TABLES = [
    { schema: "public", columns: [
        { name: "address", display_name: "住所" }, { name: "tree_height", display_name: "樹高（ｍ）" }, { name: "memo", display_name: "メモ" },
        { name: "kz_uid", display_name: "ID" }, { name: "所在地", display_name: "所在地の住所" }, { name: "note", display_name: "note" },
        { name: "x", display_name: "名" }, { name: "remarks", display_name: null },
    ] },
    { schema: "survey", columns: [{ name: "addr", display_name: "住所" }, { name: "height", display_name: "樹高(m)" }] },
    { schema: "survey", columns: [{ name: "addr", display_name: "住所 " }, { name: "memo_text", display_name: "メモ" }] },
    { schema: "other", columns: [{ name: "species", display_name: "樹種名" }, { name: "park_name", display_name: "公園の名称" }] },
]
const FILE = ["住所", "樹高(m)", "メモ", "樹種", "名称", "Note", "所在地"]
const glossary = BuildImportGlossary(FILE, TABLES, "public", 200)
result["04 glossary"] = {
    "destination is public": glossary,
    "destination is survey (the same display name uses that schema's translation)": BuildImportGlossary(FILE, TABLES, "survey", 200),
    "no destination (the translation used most)": BuildImportGlossary(["住所"], TABLES, null, 200),
    "limit": BuildImportGlossary(FILE, TABLES, "public", 2),
    "file column name is empty": BuildImportGlossary(["  "], TABLES, "public", 200),
}
check("04 kz_ columns, non-English column names, column names equal to the display name and one-character display names are not included",
    !glossary.some(g => ["kz_uid", "所在地", "note", "x"].includes(g.name)))
check("04 the translation of the address label is address of public", glossary.find(g => g.label === "住所")?.name === "address")

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    console.error(JSON.stringify(result, null, 1))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
