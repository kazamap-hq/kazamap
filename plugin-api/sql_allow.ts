// Allowlist for region pack SQL (PG keySql, DuckDB sql and macros).
// Checks the syntax tree, not regular expressions: PG through libpg-query, DuckDB through json_serialize_sql
// (quoted names and U& escapes become the same names in the tree).
// This file only checks a syntax tree (JSON). The caller (check.ts, harness) parses, so this file has no Node dependency.
//
// Allowed:
// - One expression. The value expression (SQL_VALUE) appears exactly once, as a column reference (not inside a string literal).
// - Only the functions, operators and types in the allowlists below (PG: unqualified or pg_catalog; DuckDB: unqualified or main).
//   DuckDB may also call the pack's own macros and the core macros (kz_half_width etc. and the world-wide layers' kz_global_...).
// - Column references are unqualified names only (aliased columns of a PG subquery, DuckDB macro parameters, lambda parameters).
// - A PG subquery is only SELECT <expressions> [FROM <one subquery>] [WHERE] (current packs use it to compute a value once).
//   INTO, DISTINCT, GROUP BY, set operations, LIMIT, VALUES and cross joins are rejected. The lpad/rpad length and the
//   printf/format format must be constants up to SQL_PAD_MAX. Tables, table functions, CTEs, parameters ($1), value functions
//   such as current_user, windows and aggregate options are rejected (only the PG node types in the allowlist pass).
// - DuckDB: no subqueries (FROM must be empty). A macro is CREATE OR REPLACE TEMP MACRO kz_<pack id>_...(params) AS <expression> (no TABLE).
// A pack that needs a function outside the allowlist has to change this core file (owned by the core maintainers through CODEOWNERS).
// SQL changes that stay inside the allowlist are treated as adding no capability; their correctness is left to the contract tests
// (the JS and SQL versions must agree).
//
// SECURITY (pack SQL allowlist): pack SQL that passes here is assumed safe without a human review, and it runs in the user's database
// and in the browser's DuckDB. When changing: keep checking the syntax tree (never regular expressions), keep every list an allowlist,
// and keep counting SQL_VALUE only at the randomized column name.
import { ApplySqlTemplate, SQL_VALUE } from "./index"

/** Prefix of the column name substituted for SQL_VALUE during the check */
export const SQL_CHECK_COLUMN = "kz_value"

/**
 * Column name substituted for SQL_VALUE in each check (prefix + random).
 * SECURITY (SQL injection): with a fixed name, a pack could write that name directly and put SQL_VALUE inside a string or a comment,
 * and still pass "exactly once" (at run time the value expression would land inside the string, and a ' in a column name could break
 * out). A random name is unknown when the pack is written, so the only reference counted is where SQL_VALUE was substituted.
 * When changing: keep the name unpredictable for each check.
 */
export const SqlCheckColumn = (): string =>
    `${SQL_CHECK_COLUMN}_${[...globalThis.crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, "0")).join("")}`

/** Maximum length of a template or a macro (characters) */
export const SQL_TEMPLATE_MAX = 100_000

/**
 * Maximum for arguments that set a length or width (the lpad/rpad length, numbers in a printf/format format).
 * Stops a pack from building strings of hundreds of MB that slow down the user's database or the browser's DuckDB.
 * Pack authors are outside parties, so this is an exception to leaving DoS limits to the front end.
 * Lengths and formats must be constants (no lengths built from expressions).
 */
export const SQL_PAD_MAX = 1000
/** Functions that take a length as the second argument (PG and DuckDB) */
const PAD_FUNCTIONS = ["lpad", "rpad"]
/** Functions that take widths in the format, the first argument (DuckDB) */
const FORMAT_FUNCTIONS = ["printf", "format"]
/**
 * Problem with a format string: it must be a constant string, its numbers must be SQL_PAD_MAX or less, and * or nested {}
 * (which take a width from the arguments) are rejected. null if fine
 */
const formatProblem = (format: unknown): string | null => {
    if (typeof format !== "string") { return "the format must be a constant string" }
    if (/\*/.test(format) || /\{[^{}]*\{/.test(format)) { return "the format must not take a width from the arguments" }
    if ((format.match(/\d+/g) ?? []).some(n => Number(n) > SQL_PAD_MAX)) { return `numbers in the format must be ${SQL_PAD_MAX} or less` }
    return null
}
/** Keys allowed in an inner SELECT (subquery). INTO, DISTINCT, GROUP BY, HAVING, UNION (larg, rarg), LIMIT, VALUES etc. are rejected */
const PG_INNER_SELECT_KEYS = ["targetList", "fromClause", "whereClause", "limitOption", "op"]

// ------------------------------------------------------------------ allowlists (they may grow or shrink, so checked with includes)

/** PG functions (lower case; unqualified or pg_catalog) */
export const PG_FUNCTIONS = [
    "btrim", "ltrim", "rtrim", "trim", "lower", "upper", "initcap", "left", "right", "lpad", "rpad", "length", "char_length", "character_length",
    "substr", "substring", "replace", "translate", "regexp_replace", "split_part", "strpos", "position", "concat", "concat_ws", "reverse",
    "abs", "mod", "round", "trunc", "floor", "ceil", "ceiling",
]
/** PG operators (unqualified or OPERATOR(pg_catalog....)) */
export const PG_OPERATORS = [
    "=", "<>", "!=", "<", "<=", ">", ">=", "~", "!~", "~*", "!~*", "~~", "!~~", "~~*", "!~~*", "||", "+", "-", "*", "/", "%", "BETWEEN", "NOT BETWEEN",
]
/** PG A_Expr kinds */
const PG_EXPR_KINDS = [
    "AEXPR_OP", "AEXPR_IN", "AEXPR_NULLIF", "AEXPR_LIKE", "AEXPR_ILIKE", "AEXPR_BETWEEN", "AEXPR_NOT_BETWEEN", "AEXPR_DISTINCT", "AEXPR_NOT_DISTINCT",
]
/** PG types (cast targets; unqualified or pg_catalog) */
export const PG_TYPES = [
    "int2", "int4", "int8", "int", "integer", "smallint", "bigint", "numeric", "decimal", "float4", "float8", "real", "text", "varchar", "bpchar", "bool", "boolean",
]
/**
 * PG syntax tree nodes (keys starting with an upper-case letter in libpg-query's JSON). Nodes not listed here (RangeVar = table,
 * RangeFunction = table function, WithClause, ParamRef, SQLValueFunction, WindowDef, A_Star, A_Indirection, RowExpr, CollateClause etc.)
 * are rejected
 */
const PG_NODES = [
    "SelectStmt", "ResTarget", "A_Const", "A_Expr", "BoolExpr", "CaseExpr", "CaseWhen", "ColumnRef", "FuncCall", "List", "RangeSubselect", "Alias",
    "String", "Integer", "Float", "Boolean", "SubLink", "TypeCast", "NullTest", "BooleanTest", "CoalesceExpr", "MinMaxExpr",
]

/** DuckDB functions and operators (lower case; unqualified or main) */
export const DUCK_FUNCTIONS = [
    "+", "-", "*", "/", "//", "%", "&", "|", "||",
    "abs", "floor", "ceil", "round", "trunc", "isfinite", "isnan", "least", "greatest",
    "length", "len", "strlen", "lower", "upper", "trim", "ltrim", "rtrim", "lpad", "rpad", "left", "right", "substr", "substring", "replace", "translate",
    "strpos", "contains", "starts_with", "ends_with", "concat", "concat_ws", "printf", "format", "nullif", "reverse",
    "regexp_replace", "regexp_extract", "regexp_full_match", "regexp_matches", "string_split", "array_to_string",
    "list_value", "list_concat", "list_contains", "list_transform", "list_filter", "list_extract", "map", "map_extract", "struct_extract",
    "st_makeenvelope",
]
/** Core DuckDB macros a pack may call (NormalizeMacrosSql in shared/ingest/normalize.ts), and the name prefix of the world-wide layers' macros */
export const CORE_DUCK_MACROS = ["kz_half_width", "kz_hyphen", "kz_number"]
export const CORE_DUCK_MACRO_PREFIX = "kz_global_"

/** DuckDB expression classes (class in the json_serialize_sql output) */
const DUCK_CLASSES = ["BETWEEN", "CASE", "CAST", "COLUMN_REF", "COMPARISON", "CONJUNCTION", "CONSTANT", "FUNCTION", "LAMBDA", "OPERATOR"]

// ------------------------------------------------------------------ common

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const isObject = (v: unknown): v is { [key: string]: Json } => v !== null && typeof v === "object" && !Array.isArray(v)

/**
 * Walks the syntax tree without recursion, so deep nesting cannot overflow the JS stack (same reason as api/src/manager/query_run.ts).
 * visit is called once for each object, with the parent's key
 */
const walk = (root: unknown, visit: (node: { [key: string]: Json }, key: string) => void) => {
    const stack: [unknown, string][] = [[root, ""]]
    while (stack.length) {
        const [v, key] = stack.pop()!
        if (Array.isArray(v)) { for (const e of v) { stack.push([e, key]) } continue }
        if (!isObject(v)) { continue }
        visit(v, key)
        for (const [k, e] of Object.entries(v)) { stack.push([e, k]) }
    }
}

/** Template shape: a string, within the length limit, with SQL_VALUE exactly once. Returns the reason if not, null if fine */
export const SqlTemplateShapeError = (template: unknown): string | null =>
    typeof template !== "string" ? "not a string"
        : template.length > SQL_TEMPLATE_MAX ? `longer than ${SQL_TEMPLATE_MAX}`
            : template.split(SQL_VALUE).length !== 2 ? `${SQL_VALUE} must appear exactly once` : null

// ------------------------------------------------------------------ PG (keySql)

/** keySql template -> statement to check (passed to libpg-query's parse). column is SqlCheckColumn() */
export const PgTemplateCheckSql = (template: string, column: string) => `SELECT ${ApplySqlTemplate(template, column)} AS kz_k`

const names = (list: Json): string[] | null => Array.isArray(list) && list.every(n => isObject(n) && isObject(n.String) && typeof n.String.sval === "string")
    ? list.map(n => ((n as { String: { sval: string } }).String.sval))
    : null
/** Unqualified or pg_catalog name -> the name (null otherwise) */
const pgName = (list: Json): string | null => {
    const n = names(list)
    return !n ? null : n.length === 1 ? n[0] : n.length === 2 && n[0] === "pg_catalog" ? n[1] : null
}

/**
 * Checks the syntax tree libpg-query parsed from PgTemplateCheckSql's output. column is the one passed to PgTemplateCheckSql.
 * Returns the problems (empty = passes)
 */
export const CheckPgTemplateAst = (ast: unknown, column: string): string[] => {
    const problems = new Set<string>()
    const stmts = isObject(ast) && Array.isArray(ast.stmts) ? ast.stmts : []
    if (stmts.length !== 1) { return ["must be a single expression"] }
    const top = isObject(stmts[0]) && isObject(stmts[0].stmt) ? stmts[0].stmt.SelectStmt : null
    // The outer statement must be only PgTemplateCheckSql's SELECT <expr> AS kz_k (the template must not close a parenthesis and add FROM etc.)
    if (!isObject(top) || !Array.isArray(top.targetList) || top.targetList.length !== 1
        || Object.keys(top).some(k => !["targetList", "limitOption", "op"].includes(k)) || top.op !== "SETOP_NONE") {
        return ["must be a single expression"]
    }
    let values = 0
    walk(top, (node) => {
        for (const [type, body] of Object.entries(node)) {
            if (!/^[A-Z]/.test(type)) { continue }
            if (!PG_NODES.includes(type)) { problems.add(`syntax ${type} is not allowed`); continue }
            if (!isObject(body)) { continue }
            if (type === "FuncCall") {
                const name = pgName(body.funcname)
                if (!name || !PG_FUNCTIONS.includes(name.toLowerCase())) { problems.add(`function ${(names(body.funcname) ?? ["?"]).join(".")} is not allowed`) }
                if (["over", "agg_order", "agg_filter", "agg_star", "agg_distinct", "func_variadic"].some(k => body[k] !== undefined && body[k] !== false)) {
                    problems.add(`function ${name ?? "?"}: aggregate / window options are not allowed`)
                }
                if (name && PAD_FUNCTIONS.includes(name.toLowerCase())) {
                    const len = Array.isArray(body.args) ? body.args[1] : undefined
                    const ival = isObject(len) && isObject(len.A_Const) && isObject(len.A_Const.ival) ? len.A_Const.ival.ival ?? 0 : null
                    if (typeof ival !== "number" || ival > SQL_PAD_MAX) { problems.add(`function ${name}: the length must be a constant of ${SQL_PAD_MAX} or less`) }
                }
            } else if (type === "SelectStmt") {
                // An inner SELECT may only compute a value once (FROM has at most one subquery), so cross joins, aggregates and
                // set operations cannot make it heavy
                if (Object.keys(body).some(k => !PG_INNER_SELECT_KEYS.includes(k)) || body.op !== "SETOP_NONE"
                    || (body.limitOption ?? "LIMIT_OPTION_DEFAULT") !== "LIMIT_OPTION_DEFAULT"
                    || (Array.isArray(body.fromClause) && body.fromClause.length > 1)) {
                    problems.add("subqueries must be SELECT <expressions> [FROM (<subquery>) AS <alias>] [WHERE …] only")
                }
            } else if (type === "A_Expr") {
                const op = pgName(body.name)
                if (typeof body.kind !== "string" || !PG_EXPR_KINDS.includes(body.kind)) { problems.add(`expression ${String(body.kind)} is not allowed`) }
                if (!op || !PG_OPERATORS.includes(op)) { problems.add(`operator ${(names(body.name) ?? ["?"]).join(".")} is not allowed`) }
            } else if (type === "TypeCast") {
                const t = isObject(body.typeName) ? body.typeName : null
                const name = t ? pgName(t.names) : null
                if (!t || !name || !PG_TYPES.includes(name.toLowerCase()) || t.arrayBounds !== undefined) { problems.add(`cast to ${t ? (names(t.names) ?? ["?"]).join(".") : "?"} is not allowed`) }
            } else if (type === "SubLink") {
                if (body.subLinkType !== "EXPR_SUBLINK") { problems.add(`subquery ${String(body.subLinkType)} is not allowed`) }
            } else if (type === "ColumnRef") {
                const n = names(body.fields)
                if (!n || n.length !== 1) { problems.add("column references must be unqualified names") } else if (n[0] === column) { values++ }
            } else if (type === "RangeSubselect") {
                if (body.lateral) { problems.add("LATERAL is not allowed") }
            }
        }
    })
    if (values !== 1) { problems.add(`${SQL_VALUE} must be used exactly once as an expression (found ${values})`) }
    return [...problems]
}

// ------------------------------------------------------------------ DuckDB (sql, macros)

/** sql template -> statement to check (passed to json_serialize_sql). column is SqlCheckColumn() */
export const DuckTemplateCheckSql = (template: string, column: string) => `SELECT ${ApplySqlTemplate(template, column)}`

const MACRO_RE = /^\s*CREATE OR REPLACE TEMP MACRO\s+(kz_[a-z0-9_]+)\s*\(([^()]*)\)\s+AS\s+([\s\S]+)$/i
const PARAM_RE = /^[a-z_][a-z0-9_]{0,62}$/

/** Macro -> name, parameters and body (expression). Returns the reason (a string) if the shape is wrong */
export const ParseDuckMacro = (sql: unknown, packId: string): { name: string, params: string[], body: string } | string => {
    if (typeof sql !== "string") { return "not a string" }
    if (sql.length > SQL_TEMPLATE_MAX) { return `longer than ${SQL_TEMPLATE_MAX}` }
    const m = MACRO_RE.exec(sql)
    if (!m) { return "must be CREATE OR REPLACE TEMP MACRO kz_<id>_<name>(params) AS <expression>" }
    const name = m[1].toLowerCase()
    if (!name.startsWith(`kz_${packId}_`)) { return `name must start with kz_${packId}_` }
    const params = m[2].trim() === "" ? [] : m[2].split(",").map(p => p.trim())
    if (!params.every(p => PARAM_RE.test(p))) { return "parameters must be plain names" }
    if (/^TABLE\b/i.test(m[3].trim())) { return "table macros are not allowed" }
    return { name, params, body: m[3] }
}

/** Macro body -> statement to check (passed to json_serialize_sql) */
export const DuckMacroCheckSql = (body: string) => `SELECT (${body})`

/**
 * Checks a json_serialize_sql result. macros: names of the pack's own macros (lower case; they may be called).
 * value: for a template, the column name passed to DuckTemplateCheckSql (must appear exactly once); null for a macro body.
 * Returns the problems (empty = passes)
 */
export const CheckDuckAst = (json: string, opts: { macros: ReadonlySet<string>, value: string | null }): string[] => {
    let root: Json
    try { root = JSON.parse(json) as Json } catch { return ["invalid AST"] }
    if (!isObject(root)) { return ["invalid AST"] }
    if (root.error !== false) { return [`syntax: ${typeof root.error_message === "string" ? root.error_message : "error"}`] }
    const statements = Array.isArray(root.statements) ? root.statements : []
    const node = statements.length === 1 && isObject(statements[0]) && isObject(statements[0].node) ? statements[0].node : null
    // The outer statement must be one SELECT expression (no FROM, WHERE, CTE or modifiers; the template must not close a parenthesis and add them)
    const emptyList = (v: Json | undefined) => v === undefined || (Array.isArray(v) && v.length === 0)
    if (!node || node.type !== "SELECT_NODE" || !Array.isArray(node.select_list) || node.select_list.length !== 1
        || !isObject(node.from_table) || node.from_table.type !== "EMPTY" || (node.where_clause ?? null) !== null || (node.having ?? null) !== null
        || (node.qualify ?? null) !== null || (node.sample ?? null) !== null || !emptyList(node.modifiers) || !emptyList(node.group_expressions)
        || !(isObject(node.cte_map) ? emptyList(node.cte_map.map) : node.cte_map === undefined)) {
        return ["must be a single expression"]
    }
    const problems = new Set<string>()
    let values = 0
    walk(node.select_list, (v) => {
        // Table (FROM contents) and subquery nodes
        if (typeof v.type === "string" && ("sample" in v || v.type.endsWith("_NODE"))) { problems.add(`${v.type} is not allowed`); return }
        if (typeof v.class !== "string") { return }
        if (!DUCK_CLASSES.includes(v.class)) { problems.add(`${v.class} is not allowed`); return }
        if (v.class === "FUNCTION") {
            const schema = typeof v.schema === "string" ? v.schema : ""
            const name = typeof v.function_name === "string" ? v.function_name.toLowerCase() : ""
            const known = DUCK_FUNCTIONS.includes(name) || opts.macros.has(name) || CORE_DUCK_MACROS.includes(name) || name.startsWith(CORE_DUCK_MACRO_PREFIX)
            if (!["", "main"].includes(schema) || !known || (typeof v.catalog === "string" && v.catalog !== "")) {
                problems.add(`function ${[v.catalog, schema, v.function_name].filter(Boolean).join(".")} is not allowed`)
            }
            if ((v.filter ?? null) !== null || v.distinct === true || (isObject(v.order_bys) && !emptyList(v.order_bys.orders))) {
                problems.add(`function ${name}: aggregate options are not allowed`)
            }
            // Lengths and formats must be constants, up to the maximum
            const args = Array.isArray(v.children) ? v.children : []
            const constant = (a: Json | undefined) => isObject(a) && a.class === "CONSTANT" && isObject(a.value) && a.value.is_null === false ? a.value.value : undefined
            if (PAD_FUNCTIONS.includes(name)) {
                const len = constant(args[1])
                if (typeof len !== "number" || len > SQL_PAD_MAX) { problems.add(`function ${name}: the length must be a constant of ${SQL_PAD_MAX} or less`) }
            } else if (FORMAT_FUNCTIONS.includes(name)) {
                const p = formatProblem(constant(args[0]))
                if (p) { problems.add(`function ${name}: ${p}`) }
            }
        } else if (v.class === "COLUMN_REF") {
            const n = Array.isArray(v.column_names) ? v.column_names : []
            if (n.length !== 1 || typeof n[0] !== "string") { problems.add("column references must be unqualified names") } else if (n[0] === opts.value) { values++ }
        }
    })
    if (opts.value !== null && values !== 1) { problems.add(`${SQL_VALUE} must be used exactly once as an expression (found ${values})`) }
    return [...problems]
}

// ------------------------------------------------------------------ a pack's SQL as a whole

/** Parsers (given by the caller). pg: libpg-query's parse. duck: the json_serialize_sql result (a JSON string) */
export interface SqlParsers {
    pg: (sql: string) => Promise<unknown>
    duck: (sql: string) => Promise<string>
}

/** Minimal types of the api dependencies (libpg-query, @duckdb/node-api), because the plugin-api type check cannot see api's node_modules */
type ApiDuckDB = {
    DuckDBInstance: { create: (path: string, options?: Record<string, string>) => Promise<{ connect: () => Promise<ApiDuckConnection> }> }
}
type ApiDuckConnection = {
    runAndReadAll: (sql: string, values?: unknown[]) => Promise<{ getRowObjectsJS: () => Record<string, unknown>[] }>
    closeSync: () => void
}

/**
 * Sets up the parsers from the api dependencies (check.ts, harness). requireApi is createRequire from api/package.json.
 * DuckDB runs in :memory: with external access off, and only runs json_serialize_sql (the pack's SQL is never executed)
 */
export const ApiSqlParsers = async (requireApi: (id: string) => unknown): Promise<{ parsers: SqlParsers, close: () => void }> => {
    const { parse } = requireApi("libpg-query") as { parse: (sql: string) => Promise<unknown> }
    const { DuckDBInstance } = requireApi("@duckdb/node-api") as ApiDuckDB
    const duck = await (await DuckDBInstance.create(":memory:", { enable_external_access: "false" })).connect()
    return {
        parsers: {
            pg: sql => parse(sql),
            duck: async sql => String((await duck.runAndReadAll("SELECT json_serialize_sql(CAST($1 AS VARCHAR)) AS j", [sql])).getRowObjectsJS()[0].j),
        },
        close: () => duck.closeSync(),
    }
}

/** A check result (where, and what is wrong) */
export interface SqlProblem { where: string, problem: string }

type SqlDefs = {
    normalizers?: readonly { id: string, macros: readonly unknown[], sql: unknown }[]
    grids?: readonly { id: string, macros: readonly unknown[], sql: unknown }[]
    codeKeys?: readonly { id: string, keySql: unknown }[]
}

/**
 * Checks a pack's SQL (normalizer and grid macros and sql, code key keySql) against the allowlists. packId is the macro name prefix (kz_<id>_).
 * Parse failures are also returned as problems (not thrown)
 */
export const CheckPackSql = async (pack: SqlDefs, packId: string, parsers: SqlParsers): Promise<SqlProblem[]> => {
    const problems: SqlProblem[] = []
    const add = (where: string, list: string[]) => { for (const problem of list) { problems.push({ where, problem }) } }
    const parseError = (e: unknown) => [`syntax: ${(e as Error).message.split("\n")[0]}`]
    const duckDefs = [...(pack.normalizers ?? []).map(d => ({ kind: "normalizer", d })), ...(pack.grids ?? []).map(d => ({ kind: "grid", d }))]
    // Collect the macro names first (macros may call each other, and sql may call them)
    const macros = duckDefs.flatMap(({ kind, d }) => d.macros.map((sql, i) => ({ where: `${kind} ${d.id} macro ${i + 1}`, parsed: ParseDuckMacro(sql, packId) })))
    const names = new Set(macros.flatMap(m => typeof m.parsed === "string" ? [] : [m.parsed.name]))
    for (const m of macros) {
        if (typeof m.parsed === "string") { add(m.where, [m.parsed]); continue }
        try { add(m.where, CheckDuckAst(await parsers.duck(DuckMacroCheckSql(m.parsed.body)), { macros: names, value: null })) } catch (e) { add(m.where, parseError(e)) }
    }
    for (const { kind, d } of duckDefs) {
        const where = `${kind} ${d.id} sql`
        const shape = SqlTemplateShapeError(d.sql)
        if (shape) { add(where, [shape]); continue }
        const column = SqlCheckColumn()
        try { add(where, CheckDuckAst(await parsers.duck(DuckTemplateCheckSql(d.sql as string, column)), { macros: names, value: column })) } catch (e) { add(where, parseError(e)) }
    }
    for (const k of pack.codeKeys ?? []) {
        const where = `code key ${k.id} keySql`
        const shape = SqlTemplateShapeError(k.keySql)
        if (shape) { add(where, [shape]); continue }
        const column = SqlCheckColumn()
        try { add(where, CheckPgTemplateAst(await parsers.pg(PgTemplateCheckSql(k.keySql as string, column)), column)) } catch (e) { add(where, parseError(e)) }
    }
    return problems
}
