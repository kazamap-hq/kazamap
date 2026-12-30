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
    { name: "p1 ordinary expression", keySql: "lpad(btrim({value}), 5, '0')", expect: "clean" },
    { name: "p2 computed once in a subquery (the shape current packs use)", keySql: "(SELECT CASE WHEN s ~ '^[0-9]{5}$' THEN s END FROM (SELECT NULLIF(btrim({value}), '') AS s) AS kz_s)", expect: "clean" },
    { name: "p3 cast (int) and operators", keySql: "CASE WHEN substr({value}, 1, 1)::int % 2 = 0 THEN 'a' || 'b' END", expect: "clean" },
    // Hole 4: quoted function names and U& (escapes from regular-expression checks; the same names in the syntax tree)
    { name: "p4a quoted function name", keySql: "\"pg_read_file\"({value})", expect: "error", match: "function pg_read_file" },
    { name: "p4b U& function name", keySql: "U&\"\\0070g_read_file\"({value})", expect: "error", match: "function pg_read_file" },
    { name: "p4c table right after FROM with no space", keySql: "(SELECT {value} FROM\"pg_shadow\")", expect: "error", match: "RangeVar" },
    { name: "p4d subquery that reads a table", keySql: "(SELECT max(code) FROM users WHERE name = {value})", expect: "error", match: "RangeVar" },
    { name: "p4e table function in FROM", keySql: "(SELECT {value} FROM generate_series(1, 2) AS g)", expect: "error", match: "RangeFunction" },
    { name: "p4f function that changes a setting", keySql: "set_config('search_path', 'x', false) || {value}", expect: "error", match: "function set_config" },
    { name: "p4g schema-qualified function", keySql: "public.lpad({value}, 5, '0')", expect: "error", match: "function public.lpad" },
    { name: "p4h schema-qualified operator", keySql: "{value} OPERATOR(public.||) 'x'", expect: "error", match: "operator public.||" },
    { name: "p4i current_user", keySql: "{value} || current_user", expect: "error", match: "SQLValueFunction" },
    { name: "p4j parameter", keySql: "{value} || $1", expect: "error", match: "ParamRef" },
    { name: "p4k cast to regclass", keySql: "{value}::regclass::text", expect: "error", match: "cast to regclass" },
    { name: "p4l CTE", keySql: "(WITH t AS (SELECT 1 AS a) SELECT {value})", expect: "error", match: "CommonTableExpr" },
    { name: "p4m window", keySql: "{value} || count(*) OVER ()", expect: "error", match: "not allowed" },
    { name: "p4n qualified column (another table)", keySql: "users.password || {value}", expect: "error", match: "unqualified" },
    { name: "p4o adds a FROM on the outside", keySql: "{value} FROM pg_shadow", expect: "error", match: "syntax" },
    { name: "p4p adds a statement", keySql: "{value}; DROP TABLE x; SELECT 1", expect: "error", match: "syntax" },
    { name: "p4q EXISTS subquery", keySql: "CASE WHEN EXISTS (SELECT 1) THEN {value} END", expect: "error", match: "EXISTS_SUBLINK" },
    // Hole 5: functions that build SQL (they could tell the check's value apart) -> template strings only
    { name: "p5a functions are not accepted", keySql: (t: string) => t.startsWith("kz_value") ? t : `pg_read_file('x') || ${t}`, expect: "error", match: "not a string" },
    { name: "p5b value inside a string literal", keySql: "'{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "p5c value twice", keySql: "{value} || {value}", expect: "error", match: "exactly once" },
    { name: "p5d no value", keySql: "'x'", expect: "error", match: "exactly once" },
    // Writing the check's column name directly and putting the value inside a string or comment (the check's column name is random per check, so it is not counted)
    { name: "p5e writes the check's column name directly, value inside a string", keySql: "kz_value || '{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "p5f writes the check's column name directly, value inside a comment", keySql: "kz_value /* {value} */", expect: "error", match: "exactly once as an expression" },
    { name: "p5g writes the check's column name with U&, value inside $$", keySql: "U&\"kz\\005fvalue\" || $$ {value} $$", expect: "error", match: "exactly once as an expression" },
    // A template ending in a line comment passes (at run time it is also wrapped in ( and newline + ), so the core's SQL on the same line is not lost)
    { name: "p6 ends with a line comment", keySql: "lower({value}) --", expect: "clean" },
    // Clauses of inner SELECTs, heavy computation
    { name: "p7a INTO in an inner SELECT", keySql: "(SELECT {value} INTO x)", expect: "error", match: "subqueries must be" },
    { name: "p7b cross join", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a, (SELECT 1 AS t) AS b)", expect: "error", match: "subqueries must be" },
    { name: "p7c VALUES", keySql: "(SELECT x FROM (VALUES ({value})) AS a(x))", expect: "error", match: "subqueries must be" },
    { name: "p7d UNION", keySql: "(SELECT {value} UNION SELECT 'a')", expect: "error", match: "subqueries must be" },
    { name: "p7e GROUP BY", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a GROUP BY s)", expect: "error", match: "subqueries must be" },
    { name: "p7f DISTINCT", keySql: "(SELECT DISTINCT s FROM (SELECT {value} AS s) AS a)", expect: "error", match: "subqueries must be" },
    { name: "p7g LIMIT", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a LIMIT 1)", expect: "error", match: "subqueries must be" },
    { name: "p7h WHERE passes", keySql: "(SELECT s FROM (SELECT {value} AS s) AS a WHERE s <> '')", expect: "clean" },
    { name: "p7i large lpad length", keySql: "lpad({value}, 500000000, 'x')", expect: "error", match: "constant of 1000 or less" },
    { name: "p7j lpad length is an expression", keySql: "lpad({value}, 2 * 600, 'x')", expect: "error", match: "constant of 1000 or less" },
    // ---- DuckDB sql (import; the api runs it in a child process sandbox, the web UI in DuckDB-WASM)
    { name: "d1 ordinary expression", sql: "upper(trim({value}))", expect: "clean" },
    { name: "d2 calls the pack's macro", sql: "kz_t_ok({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_ok(s) AS nullif(regexp_replace(s, '[^0-9]', '', 'g'), '')"], expect: "clean" },
    { name: "d3a quoted table function", sql: "{value} || (SELECT max(c) FROM \"read_csv\"('/etc/passwd'))", expect: "error", match: "SUBQUERY" },
    { name: "d3b adds FROM\"t\" on the outside", sql: "{value} FROM\"t\"", expect: "error", match: "syntax" },
    { name: "d3c getenv", sql: "getenv('HOME') || {value}", expect: "error", match: "function getenv" },
    { name: "d3d current_setting", sql: "current_setting('temp_directory') || {value}", expect: "error", match: "function current_setting" },
    { name: "d3e another pack's macro", sql: "kz_other_x({value})", expect: "error", match: "function kz_other_x" },
    { name: "d4a core macro", sql: "kz_number(kz_half_width({value}))", expect: "clean" },
    { name: "d4b macro of the worldwide layer", sql: "kz_global_wm_polygon({value})", expect: "clean" },
    { name: "d4c cannot create a macro named like a core macro", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_global_x(s) AS s"], expect: "error", match: "kz_t_" },
    { name: "d3f schema-qualified function", sql: "pg_catalog.upper({value})", expect: "error", match: "function pg_catalog.upper" },
    { name: "d3g adds a statement", sql: "{value}; COPY (SELECT 1) TO 'x'", expect: "error", match: "syntax" },
    { name: "d5a functions are not accepted", sql: (e: string) => `upper(${e})`, expect: "error", match: "not a string" },
    { name: "d5b value inside a string literal", sql: "upper('{value}')", expect: "error", match: "exactly once as an expression" },
    { name: "d5c writes the check's column name directly, value inside a string", sql: "kz_value || '{value}'", expect: "error", match: "exactly once as an expression" },
    { name: "d6 ends with a line comment", sql: "upper({value}) --", expect: "clean" },
    // Lengths, formats
    { name: "d7a large format width", sql: "format('{:>1000000000}', {value})", expect: "error", match: "1000 or less" },
    { name: "d7b format width from the arguments", sql: "format('{:>{}}', {value}, 100000000)", expect: "error", match: "width from the arguments" },
    { name: "d7c * in printf", sql: "printf('%*s', 100000000, {value})", expect: "error", match: "width from the arguments" },
    { name: "d7d printf format is an expression", sql: "printf({value}, 1)", expect: "error", match: "constant string" },
    { name: "d7e large rpad length", sql: "rpad({value}, 100000000, 'x')", expect: "error", match: "constant of 1000 or less" },
    { name: "d7f small printf passes", sql: "printf('%s-%02d', {value}, 3)", expect: "clean" },
    // ---- DuckDB macros
    { name: "m1 TABLE macro", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_tab(p) AS TABLE SELECT * FROM read_csv(p)"], expect: "error", match: "table macros" },
    { name: "m2 wrong name prefix", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_x_a(s) AS s"], expect: "error", match: "kz_t_" },
    { name: "m3 adds a statement after the macro", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s; COPY (SELECT 1) TO '/tmp/x'"], expect: "error", match: "syntax" },
    { name: "m4 closes the parenthesis and has two expressions", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s) , (getenv('HOME')"], expect: "error", match: "single expression" },
    { name: "m5 table function in the body", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS (SELECT count(*) FROM read_text(s))"], expect: "error", match: "SUBQUERY" },
    { name: "m6 lambda and list", sql: "kz_t_l({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_l(s) AS array_to_string(list_transform(string_split(s, ' '), w -> upper(w)), ' ')"], expect: "clean" },
    { name: "m7 comments do not count as content", sql: "kz_t_c({value})", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_c(s) AS upper(s) /* ) , (getenv('HOME') */"], expect: "clean" },
    // The check parses SELECT (body) but CREATE ... AS body is what runs: shapes that read differently between the two
    { name: "m8 closes the parenthesis and adds a statement (parentheses balance)", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s); SELECT getenv('HOME'); SELECT (1"], expect: "error" },
    { name: "m9 adds an overload (, (args) AS body)", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s, (t) AS getenv('HOME')"], expect: "error" },
    { name: "m10 overload whose body is an allowed function", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s, (t) AS upper(t)"], expect: "error" },
    { name: "m11 a line comment hides the check's closing parenthesis", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS upper(s) -- x"], expect: "error" },
    { name: "m12 TABLE after a comment", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(p) AS /**/ TABLE SELECT * FROM read_csv(p)"], expect: "error" },
    { name: "m13 unclosed block comment", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS upper(s) /*"], expect: "error" },
    { name: "m14 a string shifts the parentheses", sql: "{value}", macros: ["CREATE OR REPLACE TEMP MACRO kz_t_a(s) AS s || ')' , (getenv('HOME')"], expect: "error" },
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
    if (!ok) { failures.push(`${c.name}: expected ${c.expect}${c.match ? ` (${c.match})` : ""}, got ${JSON.stringify(r)}`) }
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
    "r1 a function as sql is not loaded": loaded.failures.filter(f => f.id === "ta").map(f => f.error),
    "r2 getter: keeps the value from load time": [tb?.sql, tb?.sql],
    "r3 a macro added later is not run": tc?.macros ?? null,
}
if (registry["r1 a function as sql is not loaded"].length !== 1) { failures.push("r1: a function as sql was loaded") }
if (registry["r2 getter: keeps the value from load time"].some(v => v !== "upper({value})")) { failures.push(`r2: ${JSON.stringify(registry["r2 getter: keeps the value from load time"])}`) }
if (registry["r3 a macro added later is not run"]?.length !== 1) { failures.push("r3: a macro added later is visible") }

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
const startupFailures = PackFailures()
console.warn = warn
UseCodeKeySqlCheck(null)
const startupResult = {
    "s1 a pack that passes is loaded": startup.packs.map(p => p.manifest.id),
    "s2 a pack that fails is not loaded": startup.failures,
    "s3 the current packs and the worldwide layer pass": { failures: startupFailures },
}
if (startupResult["s1 a pack that passes is loaded"].join() !== "sa") { failures.push(`s1: ${JSON.stringify(startupResult["s1 a pack that passes is loaded"])}`) }
if (startup.failures.length !== 2 || !startup.failures.every(f => f.error.includes("keySql is not allowed"))) { failures.push(`s2: ${JSON.stringify(startup.failures)}`) }
if (startupFailures.length) { failures.push(`s3: ${JSON.stringify(startupFailures)}`) }

// ---- assembly at run time: even with a template ending in a line comment, the core's SQL that follows (AS k FROM t) is not lost
const { parse: pgParse } = requireApi("libpg-query") as { parse: (sql: string) => Promise<{ stmts: { stmt: { SelectStmt?: { fromClause?: unknown[] } } }[] }> }
const applied = `SELECT ${ApplySqlTemplate("lower({value}) --", "c")} AS k FROM t`
const appliedAst = await pgParse(applied)
const assembly = { "a1 what follows a line comment is kept": { sql: applied, from: appliedAst.stmts[0]?.stmt.SelectStmt?.fromClause?.length ?? 0 } }
if (assembly["a1 what follows a line comment is kept"].from !== 1) { failures.push(`a1: ${JSON.stringify(assembly)}`) }

// ---- the current packs (plugins.gen.ts) report nothing. Not in the golden: which packs are present depends on the checkout
for (const p of Packs()) {
    const problems = await CheckPackSql(p.pack, p.manifest.id, parsers)
    if (problems.length) { failures.push(`pack ${p.manifest.id}: ${JSON.stringify(problems)}`) }
}
close()

const actual = JSON.stringify({ cases: results, registry, startup: startupResult, assembly }, null, 2) + "\n"
if (UPDATE) {
    writeFileSync(GOLDEN_PATH, actual)
    console.log(`[SQL_ALLOW] golden rewritten: ${path.relative(process.cwd(), GOLDEN_PATH)}`)
} else {
    let expected = ""
    try { expected = readFileSync(GOLDEN_PATH, "utf8") } catch { failures.push("no golden (make it with --update)") }
    if (expected && expected !== actual) { failures.push("differs from the golden (rewrite it with --update and read the diff)") }
}
for (const f of failures) { console.error("[SQL_ALLOW] NG", f) }
console.log(`[SQL_ALLOW] ${CASES.length} cases, NG ${failures.length}`)
process.exit(failures.length ? 1 : 0)
