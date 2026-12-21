// Finds calls to functions that are not schema-qualified in migrate SQL.
// migrate runs as the admin user (or the owner role) with the default search_path ("$user", public). If someone who can CREATE in public puts a function
// with matching types there, an unqualified call resolves to it and runs with the admin user's privileges. In MVIEW and VIEW definitions and DEFAULTs, the resolved function is
// fixed into the definition and keeps running on every later REFRESH and INSERT. So every function in migrate SQL must be qualified with pg_catalog, the PostGIS schema, etc.
// - Violation: a call to a function with a single-part name (including row_number(), last_value(x), count(*); the two exceptions are below)
//   - unnest(...) with two or more arguments in FROM: this is FROM syntax, not a function; the parser rewrites it to pg_catalog.unnest (qualifying it is an error)
// - CREATE FUNCTION and PROCEDURE bodies are not read here, so it is a violation unless SET search_path (which pins how names in the body resolve) is attached.
//   A later version that runs ALTER FUNCTION ... SET search_path on the same name is accepted.
// - A DO block body is split into tokens, and `(` right after an unqualified name is taken as a function call (strings, comments and keywords are excluded).
//   SET LOCAL search_path would also change where a later CREATE EXTENSION in the same transaction installs, so the form of setting it before the DO is not used.
//
// Usage: npx tsx tools/check_migrate_sql.ts <file ...> (without arguments, every migrate/ of api and tile-server). Exits with 1 on a violation.
// Run by .githooks/pre-commit on the staged migrate SQL.
import { readdirSync, readFileSync, statSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "libpg-query"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOTS = [path.resolve(HERE, "../migrate"), path.resolve(HERE, "../../tile-server/migrate")]

const walk = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const p = path.join(dir, name)
    return statSync(p).isDirectory() ? walk(p) : name.endsWith(".sql") ? [p] : []
})

/** Replaces kazamap placeholders ($T{name}, $T_v1{name}, ${schema}, ${prefix}) with names the parser accepts (not with the same length, so positions are reported by line). */
const expand = (sql: string) => sql
    .replace(/\$T(?:_v\d+)?\{([A-Za-z0-9_]+)\}/g, (_m, n: string) => `kz_schema.${n}`)
    .replace(/\$\{schema\}/g, "kz_schema")
    .replace(/\$\{prefix\}/g, "")

type Node = unknown
type Found = { location: number, message: string }

const names = (list: Node): string[] => Array.isArray(list) ? list.map(n => (n as { String?: { sval?: string } })?.String?.sval ?? "") : []

/** Words in a DO body that are not taken as function calls (SQL and PL/pgSQL keywords and type names that can be followed by `(`). */
const NOT_FUNCTIONS = [
    "if", "elsif", "while", "in", "exists", "and", "or", "not", "values", "array", "row", "cast", "coalesce", "nullif", "greatest", "least",
    "any", "all", "some", "return", "returning", "using", "case", "when", "then", "else", "select", "perform", "over", "filter", "within",
    "from", "where", "on", "as", "extract", "position", "substring", "trim", "overlay", "numeric", "decimal", "varchar", "char", "character",
    "bit", "interval", "timestamp", "time", "float", "loop", "into", "execute", "raise",
]

/** From a DO body (PL/pgSQL), picks the names of unqualified function calls and their positions in the body. */
const unqualifiedCallsInBody = (body: string): { name: string, offset: number }[] => {
    const out: { name: string, offset: number }[] = []
    let i = 0
    while (i < body.length) {
        const c = body[i]
        if (c === "-" && body[i + 1] === "-") { const nl = body.indexOf("\n", i); i = nl < 0 ? body.length : nl + 1; continue }
        if (c === "/" && body[i + 1] === "*") { const end = body.indexOf("*/", i + 2); i = end < 0 ? body.length : end + 2; continue }
        if (c === "'") { i++; while (i < body.length && !(body[i] === "'" && body[i + 1] !== "'")) { i += body[i] === "'" ? 2 : 1 } i++; continue }
        if (c === "\"") { const end = body.indexOf("\"", i + 1); i = end < 0 ? body.length : end + 1; continue }
        if (/[A-Za-z_]/.test(c)) {
            let j = i + 1
            while (j < body.length && /[A-Za-z0-9_$]/.test(body[j])) { j++ }
            const word = body.slice(i, j)
            let k = j
            while (k < body.length && /\s/.test(body[k])) { k++ }
            const qualified = i > 0 && body[i - 1] === "."
            if (body[k] === "(" && !qualified && !NOT_FUNCTIONS.includes(word.toLowerCase())) { out.push({ name: word, offset: i }) }
            i = j
            continue
        }
        i++
    }
    return out
}

const check = (tree: Node, found: Found[], ctx: { unnestOk: Set<Node> }) => {
    const visit = (node: Node, stmtLocation: number) => {
        if (Array.isArray(node)) { node.forEach(n => visit(n, stmtLocation)); return }
        if (!node || typeof node !== "object") { return }
        const obj = node as Record<string, unknown>
        // unnest(a, b, ...) with two or more arguments in FROM is FROM syntax
        if (obj.RangeFunction) {
            for (const item of ((obj.RangeFunction as { functions?: Node[] }).functions ?? [])) {
                const fc = ((item as { List?: { items?: Node[] } })?.List?.items?.[0] as { FuncCall?: { funcname?: Node, args?: Node[] } } | undefined)?.FuncCall
                if (fc && names(fc.funcname).join(".") === "unnest" && (fc.args?.length ?? 0) > 1) { ctx.unnestOk.add(fc) }
            }
        }
        if (obj.FuncCall) {
            const fc = obj.FuncCall as { funcname?: Node, location?: number }
            const fn = names(fc.funcname)
            if (fn.length === 1 && !ctx.unnestOk.has(fc)) {
                found.push({ location: fc.location ?? stmtLocation, message: `unqualified function call: ${fn[0]}() (write pg_catalog.${fn[0]}() or the extension's schema)` })
            }
        }
        if (obj.CreateFunctionStmt) {
            const fn = obj.CreateFunctionStmt as { funcname?: Node, options?: Node[] }
            const options = (fn.options ?? []) as { DefElem?: { defname?: string, arg?: { VariableSetStmt?: { name?: string } } } }[]
            const pinned = options.some(o => o.DefElem?.defname === "set" && o.DefElem.arg?.VariableSetStmt?.name === "search_path")
            const name = names(fn.funcname).at(-1) ?? ""
            if (!pinned && !PINNED_LATER.has(name)) {
                found.push({ location: stmtLocation, message: `CREATE FUNCTION ${name} without SET search_path (its body is not checked; pin it, e.g. SET search_path = pg_catalog)` })
            }
        }
        for (const v of Object.values(obj)) { visit(v, stmtLocation) }
    }
    visit(tree, 0)
}

/** libpg-query positions (in bytes; they differ from character positions when the SQL has non-ASCII text) -> line */
const lineOfByte = (sql: string, byteOffset: number) => Buffer.from(sql).subarray(0, byteOffset).toString().split("\n").length
/** Character position -> line (a DO body is tokenized by this script, so positions are in characters) */
const lineOf = (sql: string, offset: number) => sql.slice(0, offset).split("\n").length

const checkFile = async (file: string): Promise<string[]> => {
    const raw = readFileSync(file, "utf8")
    const sql = expand(raw)
    let tree: { stmts?: { stmt: Node, stmt_location?: number }[] }
    try {
        tree = await parse(sql) as typeof tree
    } catch (e) {
        return [`${file}: cannot parse (${(e as Error).message})`]
    }
    const out: string[] = []
    for (const s of tree.stmts ?? []) {
        const at = s.stmt_location ?? 0
        const stmt = s.stmt as Record<string, unknown>
        if (stmt.DoStmt) {
            const args = ((stmt.DoStmt as { args?: Node[] }).args ?? []) as { DefElem?: { defname?: string, arg?: { String?: { sval?: string } } } }[]
            const body = args.find(a => a.DefElem?.defname === "as")?.DefElem?.arg?.String?.sval ?? ""
            const bodyAt = sql.indexOf(body, Buffer.from(sql).subarray(0, at).toString().length)
            for (const call of unqualifiedCallsInBody(body)) {
                out.push(`${file}:${lineOf(sql, (bodyAt < 0 ? at : bodyAt) + call.offset)}: unqualified function call in DO block: ${call.name}() (write pg_catalog.${call.name}())`)
            }
        }
        const found: Found[] = []
        check(s.stmt, found, { unnestOk: new Set() })
        for (const f of found) { out.push(`${file}:${lineOfByte(sql, f.location || at)}: ${f.message}`) }
    }
    return out
}

/**
 * Names of functions resolved in a later version: ones given ALTER FUNCTION ... SET search_path, recreated with SET search_path, or dropped.
 * A CREATE FUNCTION in an earlier version is overwritten by these in the end even on a newly installed DB.
 */
const PINNED_LATER = new Set<string>()
for (const file of ROOTS.flatMap(walk)) {
    const text = readFileSync(file, "utf8")
    for (const m of text.matchAll(/ALTER\s+FUNCTION\s+(?:\$T\{([A-Za-z0-9_]+)\}|[A-Za-z0-9_."]+\.([A-Za-z0-9_]+)|([A-Za-z0-9_]+))\s*\([^)]*\)\s*SET\s+search_path/gi)) {
        PINNED_LATER.add(m[1] ?? m[2] ?? m[3])
    }
    for (const m of text.matchAll(/DROP\s+FUNCTION\s+(?:IF\s+EXISTS\s+)?(?:\$T\{([A-Za-z0-9_]+)\}|[A-Za-z0-9_."]+\.([A-Za-z0-9_]+)|([A-Za-z0-9_]+))/gi)) {
        PINNED_LATER.add(m[1] ?? m[2] ?? m[3])
    }
    const tree = await parse(expand(text)).catch(() => null) as { stmts?: { stmt: Record<string, unknown> }[] } | null
    for (const s of tree?.stmts ?? []) {
        const fn = s.stmt.CreateFunctionStmt as { funcname?: Node, options?: { DefElem?: { defname?: string, arg?: { VariableSetStmt?: { name?: string } } } }[] } | undefined
        if (fn?.options?.some(o => o.DefElem?.defname === "set" && o.DefElem.arg?.VariableSetStmt?.name === "search_path")) {
            PINNED_LATER.add(names(fn.funcname).at(-1) ?? "")
        }
    }
}

const files = process.argv.slice(2).length ? process.argv.slice(2).map(f => path.resolve(f)) : ROOTS.flatMap(walk)
const problems = (await Promise.all(files.map(checkFile))).flat()
if (problems.length) {
    console.error(problems.join("\n"))
    console.error(`\n${problems.length} problem(s) in migrate SQL. Qualify functions with their schema (33d C-4).`)
    process.exit(1)
}
