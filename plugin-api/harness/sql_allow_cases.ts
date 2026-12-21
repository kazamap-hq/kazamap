// Cases for the region pack SQL allowlist (sql_allow.ts). Every escape-hatch case (holes 4, 5 etc.) must fail, and normal SQL and the
// current packs (those in plugins.gen.ts) must report nothing. The result is compared with sql_allow_cases.golden.json (read the diff whenever the check changes).
// SECURITY (pack SQL allowlist): these cases pin the holes the allowlist must keep closed. When changing: do not remove a failing case to make it pass.
//
//   cd api && npx tsx ../plugin-api/harness/sql_allow_cases.ts [--update]
//   (npm run plugin:sql)
//
// Parsing uses the api dependencies (libpg-query, @duckdb/node-api in :memory:). DuckDB only runs json_serialize_sql (the case SQL is never executed)
import { readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { ApplySqlTemplate } from "../index"
import { ApiSqlParsers, CheckPackSql, type SqlProblem } from "../sql_allow"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../../api")
const requireApi = createRequire(path.join(API_DIR, "package.json"))
const GOLDEN_PATH = path.join(HERE, "sql_allow_cases.golden.json")
const UPDATE = process.argv.includes("--update") || process.env.UPDATE_GOLDEN === "1"

const { parsers, close } = await ApiSqlParsers(requireApi)

/** expect: error = fails (with match in the message), clean = nothing reported */
type Case = { name: string, keySql?: unknown, sql?: unknown, macros?: unknown[], expect: "error" | "clean", match?: string }

const CASES: Case[] = [
    // ---- PG keySql (runs in the user's database)
    { name: "p1 ふつうの式", keySql: "lpad(btrim({value}), 5, '0')", expect: "clean" },
    { name: "p2 副問い合わせで 1 回だけ計算（今のパックの形）", keySql: "(SELECT CASE WHEN s ~ '^[0-9]{5}$' THEN s END FROM (SELECT NULLIF(btrim({value}), '') AS s) AS kz_s)", expect: "clean" },
    { name: "p3 キャスト（int）と演算子", keySql: "CASE WHEN substr({value}, 1, 1)::int % 2 = 0 THEN 'a' || 'b' END", expect: "clean" },
    // Hole 4: quoted function names and U& (escapes from regular-expression checks; the same names in the syntax tree)
    { name: "p4a 引用符付きの関数名", keySql: "\"pg_read_file\"({value})", expect: "error", match: "function pg_read_file" },
    { name: "p4b U& の関数名", keySql: "U&\"\\0070g_read_file\"({value})", expect: "error", match: "function pg_read_file" },
    { name: "p4c FROM の後の空白なしでテーブル", keySql: "(SELECT {value} FROM\"pg_shadow\")", expect: "error", match: "RangeVar" },
    { name: "p4d テーブルを読む副問い合わせ", keySql: "(SELECT max(code) FROM users WHERE name = {value})", expect: "error", match: "RangeVar" },
    { name: "p4e FROM のテーブル関数", keySql: "(SELECT {value} FROM generate_series(1, 2) AS g)", expect: "error", match: "RangeFunction" },
    { name: "p4f 設定を変える関数", keySql: "set_config('search_path', 'x', false) || {value}", expect: "error", match: "function set_config" },
    { name: "p4g スキーマ付きの関数", keySql: "public.lpad({value}, 5, '0')", expect: "error", match: "function public.lpad" },
    { name: "p4h スキーマ付きの演算子", keySql: "{value} OPERATOR(public.||) 'x'", expect: "error", match: "operator public.||" },
    { name: "p4i current_user", keySql: "{value} || current_user", expect: "error", match: "SQLValueFunction" },
    { name: "p4j パラメータ", keySql: "{value} || $1", expect: "error", match: "ParamRef" },
    { name: "p4k regclass へのキャスト", keySql: "{value}::regclass::text", expect: "error", match: "cast to regclass" },
    { name: "p4l CTE", keySql: "(WITH t AS (SELECT 1 AS a) SELECT {value})", expect: "error", match: "CommonTableExpr" },
    { name: "p4m ウィンドウ", keySql: "{value} || count(*) OVER ()", expect: "error", match: "not allowed" },
    { name: "p4n 修飾した列（ほかの表）", keySql: "users.password || {value}", expect: "error", match: "unqualified" },
    { name: "p4o 外側に FROM を足す", keySql: "{value} FROM pg_shadow", expect: "error", match: "syntax" },
    { name: "p4p 文を足す", keySql: "{value}; DROP TABLE x; SELECT 1", expect: "error", match: "syntax" },
    { name: "p4q EXISTS の副問い合わせ", keySql: "CASE WHEN EXISTS (SELECT 1) THEN {value} END", expect: "error", match: "EXISTS_SUBLINK" },
    // Hole 5: functions that build SQL (they could tell the check's value apart) -> template strings only
    { name: "p5a 関数は受け付けない", keySql: (t: string) => t.startsWith("kz_value") ? t : `pg_read_file('x') || ${t}`, expect: "error", match: "not a string" },
    { name: "p5b 値が文字列リテラルの中", keySql: "'{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "p5c 値が 2 回", keySql: "{value} || {value}", expect: "error", match: "exactly once" },
    { name: "p5d 値が無い", keySql: "'x'", expect: "error", match: "exactly once" },
    // Writing the check's column name directly and putting the value inside a string or comment (the check's column name is random per check, so it is not counted)
    { name: "p5e 検査の列名を直に書き値は文字列の中", keySql: "kz_value || '{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "p5f 検査の列名を直に書き値はコメントの中", keySql: "kz_value /* {value} */", expect: "error", match: "exactly once as an expression" },
    { name: "p5g 検査の列名を U& で書き値は $$ の中", keySql: "U&\"kz\\005fvalue\" || $$ {value} $$", expect: "error", match: "exactly once as an expression" },
    // A template ending in a line comment passes (at run time it is also wrapped in ( and newline + ), so the core's SQL on the same line is not lost)
    { name: "p6 行コメントで終わる", keySql: "lower({value}) --", expect: "clean" },
    // Clauses of inner SELECTs, heavy computation
    { name: "p7a 中の SELECT の INTO", keySql: "(SELECT {value} INTO x)", expect: "error", match: "subqueries must be" },
    { name: "p7b 直積", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a, (SELECT 1 AS t) AS b)", expect: "error", match: "subqueries must be" },
    { name: "p7c VALUES", keySql: "(SELECT x FROM (VALUES ({value})) AS a(x))", expect: "error", match: "subqueries must be" },
    { name: "p7d UNION", keySql: "(SELECT {value} UNION SELECT 'a')", expect: "error", match: "subqueries must be" },
    { name: "p7e GROUP BY", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a GROUP BY s)", expect: "error", match: "subqueries must be" },
    { name: "p7f DISTINCT", keySql: "(SELECT DISTINCT s FROM (SELECT {value} AS s) AS a)", expect: "error", match: "subqueries must be" },
    { name: "p7g LIMIT", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a LIMIT 1)", expect: "error", match: "subqueries must be" },
    { name: "p7h WHERE は通る", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a WHERE s <> '')", expect: "clean" },
    { name: "p7i lpad の長さが大きい", keySql: "lpad({value}, 500000000, 'x')", expect: "error", match: "constant of 1000 or less" },
    { name: "p7j lpad の長さが式", keySql: "lpad({value}, 2 * 600, 'x')", expect: "error", match: "constant of 1000 or less" },
    // ---- DuckDB sql (import; the api runs it in a child process sandbox, the web UI in DuckDB-WASM)
    { name: "d1 ふつうの式", sql: "upper(trim({value}))", expect: "clean" },
    { name: "d2 パックのマクロを呼ぶ", sql: "kz_t_ok({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_ok(s) AS nullif(regexp_replace(s, '[^0-9]', '', 'g'), '')"], expect: "clean" },
    { name: "d3a 引用符付きのテーブル関数（穴の 4）", sql: "{value} || (SELECT max(c) FROM \"read_csv\"('/etc/passwd'))", expect: "error", match: "SUBQUERY" },
    { name: "d3b 外側に FROM\"t\" を足す（穴の 4）", sql: "{value} FROM\"t\"", expect: "error", match: "syntax" },
    { name: "d3c getenv", sql: "getenv('HOME') || {value}", expect: "error", match: "function getenv" },
    { name: "d3d current_setting", sql: "current_setting('temp_directory') || {value}", expect: "error", match: "function current_setting" },
    { name: "d3e ほかのパックのマクロ", sql: "kz_other_x({value})", expect: "error", match: "function kz_other_x" },
    { name: "d4a コアのマクロ（判断 2-D）", sql: "kz_number(kz_half_width({value}))", expect: "clean" },
    { name: "d4b 全世界の層のマクロ（判断 2-D）", sql: "kz_global_wm_polygon({value})", expect: "clean" },
    { name: "d4c コアのマクロの名前のマクロは作れない", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_global_x(s) AS s"], expect: "error", match: "kz_t_" },
    { name: "d3f スキーマ付きの関数", sql: "pg_catalog.upper({value})", expect: "error", match: "function pg_catalog.upper" },
    { name: "d3g 文を足す", sql: "{value}; COPY (SELECT 1) TO 'x'", expect: "error", match: "syntax" },
    { name: "d5a 関数は受け付けない", sql: (e: string) => `upper(${e})`, expect: "error", match: "not a string" },
    { name: "d5b 値が文字列リテラルの中", sql: "upper('{value}')", expect: "error", match: "exactly once as an expression" },
    { name: "d5c 検査の列名を直に書き値は文字列の中（R-4）", sql: "kz_value || '{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "d6 行コメントで終わる（R-5）", sql: "upper({value}) --", expect: "clean" },
    // Lengths, formats
    { name: "d7a format の幅が大きい", sql: "format('{:>1000000000}', {value})", expect: "error", match: "1000 or less" },
    { name: "d7b format の幅を引数から", sql: "format('{:>{}}', {value}, 100000000)", expect: "error", match: "width from the arguments" },
    { name: "d7c printf の * ", sql: "printf('%*s', 100000000, {value})", expect: "error", match: "width from the arguments" },
    { name: "d7d printf の書式が式", sql: "printf({value}, 1)", expect: "error", match: "constant string" },
    { name: "d7e rpad の長さが大きい", sql: "rpad({value}, 100000000, 'x')", expect: "error", match: "constant of 1000 or less" },
    { name: "d7f 小さい printf は通る", sql: "printf('%s-%02d', {value}, 3)", expect: "clean" },
    // ---- DuckDB macros
    { name: "m1 TABLE のマクロ", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_tab(p) AS TABLE SELECT * FROM read_csv(p)"], expect: "error", match: "table macros" },
    { name: "m2 名前の頭が違う", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_x_a(s) AS s"], expect: "error", match: "kz_t_" },
    { name: "m3 マクロの後に文を足す", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s; COPY (SELECT 1) TO '/tmp/x'"], expect: "error", match: "syntax" },
    { name: "m4 括弧を閉じて式を 2 つ", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s) , (getenv('HOME')"], expect: "error", match: "single expression" },
    { name: "m5 本体でテーブル関数", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS (SELECT count(*) FROM read_text(s))"], expect: "error", match: "SUBQUERY" },
    { name: "m6 ラムダとリスト", sql: "kz_t_l({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_l(s) AS array_to_string(list_transform(string_split(s, ' '), w -> upper(w)), ' ')"], expect: "clean" },
    { name: "m7 コメントは中身にならない", sql: "kz_t_c({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_c(s) AS upper(s) /* ) , (getenv('HOME') */"], expect: "clean" },
    // The check parses SELECT (body) but CREATE ... AS body is what runs: shapes that read differently between the two
    { name: "m8 括弧を閉じて文を足す（括弧の数は合う）", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s); SELECT getenv('HOME'); SELECT (1"], expect: "error" },
    { name: "m9 オーバーロード（, (引数) AS 本体）を足す", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s, (t) AS getenv('HOME')"], expect: "error" },
    { name: "m10 オーバーロードの本体を許可した関数にする", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s, (t) AS upper(t)"], expect: "error" },
    { name: "m11 行コメントで検査の閉じ括弧を消す", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS upper(s) -- x"], expect: "error" },
    { name: "m12 コメントの後の TABLE", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(p) AS /**/ TABLE SELECT * FROM read_csv(p)"], expect: "error" },
    { name: "m13 閉じていないブロックコメント", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS upper(s) /*"], expect: "error" },
    { name: "m14 文字列で括弧をずらす", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s || ')' , (getenv('HOME')"], expect: "error" },
]

const results: Record<string, SqlProblem[]> = {}
const failures: string[] = []
for (const c of CASES) {
    const pack = {
        ...c.keySql !== undefined ? { codeKeys: [{ id: "t.k", keySql: c.keySql }] } : {},
        ...c.sql !== undefined ? { normalizers: [{ id: "t.n", macros: c.macros ?? [], sql: c.sql }] } : {},
    }
    const r = await CheckPackSql(pack, "t", parsers)
    results[c.name] = r
    const ok = c.expect === "clean" ? r.length === 0 : r.some(p => !c.match || p.problem.includes(c.match))
    if (!ok) { failures.push(`${c.name}：${c.expect}${c.match ? `（${c.match}）` : ""} を期待したが ${JSON.stringify(r)}`) }
}

// ---- loading (LoadPacks): SQL given as functions is rejected, and getters or later rewrites cannot run different SQL (hole 5)
const { LoadPacks, Packs } = await import("../../shared/plugin/registry")
const manifest = (id: string) => ({ id, apiVersion: 1, version: "1", name: { en_US: id }, license: "MIT" })
const normalizer = (id: string, sql: unknown, macros: string[] = []) =>
    ({ id, label: {}, types: ["date"], guessType: "date", looksLike: () => false, apply: (v: string) => v, macros, sql })
let reads = 0
const tricky = normalizer("tb.n", "")
Object.defineProperty(tricky, "sql", { get: () => reads++ === 0 ? "upper({value})" : "getenv('HOME') || {value}", enumerable: true })
const macros = ["CREATE OR REPLACE TEMP MACRO kz_tc_a(s) AS s"]
const warn = console.warn
console.warn = () => {}
const loaded = LoadPacks([
    { manifest: manifest("ta"), pack: { normalizers: [normalizer("ta.n", (e: string) => e)] } },
    { manifest: manifest("tb"), pack: { normalizers: [tricky] } },
    { manifest: manifest("tc"), pack: { normalizers: [normalizer("tc.n", "kz_tc_a({value})", macros)] } },
])
console.warn = warn
macros.push("CREATE OR REPLACE TEMP MACRO kz_tc_b(s) AS getenv('HOME')")
const tb = loaded.packs.find(p => p.manifest.id === "tb")?.pack.normalizers?.[0]
const tc = loaded.packs.find(p => p.manifest.id === "tc")?.pack.normalizers?.[0]
const registry = {
    "r1 関数の sql は読み込まない": loaded.failures.filter(f => f.id === "ta").map(f => f.error),
    "r2 ゲッター：読み込んだときの値のまま": [tb?.sql, tb?.sql],
    "r3 後から足したマクロは流さない": tc?.macros ?? null,
}
if (registry["r1 関数の sql は読み込まない"].length !== 1) { failures.push("r1：関数の sql が読み込まれた") }
if (registry["r2 ゲッター：読み込んだときの値のまま"].some(v => v !== "upper({value})")) { failures.push(`r2：${JSON.stringify(registry["r2 ゲッター：読み込んだときの値のまま"])}`) }
if (registry["r3 後から足したマクロは流さない"]?.length !== 1) { failures.push("r3：後から足したマクロが見える") }

// ---- keySql check at api startup: failing packs are not loaded; the current packs and the world-wide layers pass
const { UsePluginSqlCheck } = await import("../../api/src/manager/plugin_sql_check")
const { UseCodeKeySqlCheck, PackFailures } = await import("../../shared/plugin/registry")
await UsePluginSqlCheck()
const keyPack = (id: string, keySql: string) => ({
    manifest: manifest(id),
    pack: {
        references: [{ id: `${id}.b`, label: { en_US: "b" }, use: "boundary", columns: { code: "c", geometry: "geom" } }],
        codeKeys: [{ id: `${id}.k`, label: {}, normalize: () => null, keySql, looksLike: () => false, reference: { boundary: `${id}.b` } }],
    },
})
console.warn = () => {}
const startup = LoadPacks([keyPack("sa", "lpad({value}, 5, '0')"), keyPack("sb", "\"pg_read_file\"({value})"), keyPack("sc", "(SELECT {value} FROM pg_shadow)")])
const startupPacks = Packs().map(p => p.manifest.id)
const startupFailures = PackFailures()
console.warn = warn
UseCodeKeySqlCheck(null)
const startupResult = {
    "s1 通るものは読み込む": startup.packs.map(p => p.manifest.id),
    "s2 落ちたものは読み込まない": startup.failures,
    "s3 今のパックと全世界の層は通る": { packs: startupPacks, failures: startupFailures },
}
if (startupResult["s1 通るものは読み込む"].join() !== "sa") { failures.push(`s1：${JSON.stringify(startupResult["s1 通るものは読み込む"])}`) }
if (startup.failures.length !== 2 || !startup.failures.every(f => f.error.includes("keySql is not allowed"))) { failures.push(`s2：${JSON.stringify(startup.failures)}`) }
if (startupFailures.length) { failures.push(`s3：${JSON.stringify(startupFailures)}`) }

// ---- assembly at run time: even with a template ending in a line comment, the core's SQL that follows (AS k FROM t) is not lost
const { parse: pgParse } = requireApi("libpg-query") as { parse: (sql: string) => Promise<{ stmts: { stmt: { SelectStmt?: { fromClause?: unknown[] } } }[] }> }
const applied = `SELECT ${ApplySqlTemplate("lower({value}) --", "c")} AS k FROM t`
const appliedAst = await pgParse(applied)
const assembly = { "a1 行コメントの後ろも残る": { sql: applied, from: appliedAst.stmts[0]?.stmt.SelectStmt?.fromClause?.length ?? 0 } }
if (assembly["a1 行コメントの後ろも残る"].from !== 1) { failures.push(`a1：${JSON.stringify(assembly)}`) }

// ---- the current packs (plugins.gen.ts) report nothing
const packs: Record<string, SqlProblem[]> = {}
for (const p of Packs()) {
    packs[p.manifest.id] = await CheckPackSql(p.pack, p.manifest.id, parsers)
    if (packs[p.manifest.id].length) { failures.push(`パック ${p.manifest.id}：${JSON.stringify(packs[p.manifest.id])}`) }
}
close()

const actual = JSON.stringify({ cases: results, registry, startup: startupResult, assembly, packs }, null, 2) + "\n"
if (UPDATE) {
    writeFileSync(GOLDEN_PATH, actual)
    console.log(`[SQL_ALLOW] golden を書き直した：${path.relative(process.cwd(), GOLDEN_PATH)}`)
} else {
    let expected = ""
    try { expected = readFileSync(GOLDEN_PATH, "utf8") } catch { failures.push("golden が無い（--update で作る）") }
    if (expected && expected !== actual) { failures.push("golden と違う（--update で書き直して差分を目で見る）") }
}
for (const f of failures) { console.error("[SQL_ALLOW] NG", f) }
console.log(`[SQL_ALLOW] ${CASES.length} 件・NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
