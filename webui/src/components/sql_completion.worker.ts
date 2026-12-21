// Worker for SQL completion. Plugs dt-sql-parser's PostgreSQL into the wiring of Monaco's editor.worker (initialize); monaco-sql-languages is not used.
// dt-sql-parser is imported deeply for the PG dialect only, so that parsers of other dialects are not bundled.

import { PostgreSQL } from "dt-sql-parser/dist/parser/postgresql"
import { EntityContextType } from "dt-sql-parser/dist/parser/common/types"
import { ColumnDeclareType, TableDeclareType, type ColumnEntityContext, type CommonEntityContext, type EntityContext } from "dt-sql-parser/dist/parser/common/entityCollector"
import type { worker } from "monaco-editor"
import { initialize } from "monaco-editor/editor/editor.worker"
import type { SqlCaretContext, SqlCompletionWorkerApi, SqlCte, SqlDerivedColumn, SqlSource } from "./sql_completion.types"
import { DerivedColumnName, FindCtes, SourceMatchesQualifier, SplitIdentPath, SqlTokens, StatementTokensAt } from "./sql_scan"

// The default ANTLR error listener writes "line 1:12 extraneous input ..." to console.error for every broken SQL (it cannot be turned off through the library settings).
// Completion does not look at syntax errors, so only lines of that form are silenced.
const consoleError = console.error
console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && /^line \d+:\d+ /.test(args[0])) { return }
    consoleError(...args)
}

/**
 * dt-sql-parser (ANTLR) counts positions in code points, but Monaco counts in UTF-16.
 * Surrogate pairs are replaced with two BMP characters to align the positions. The length does not change, so names are cut from the original string at the same positions
 * (using the text of the replaced string as it is would garble names containing rare kanji and they would not match the catalog).
 */
const toBmp = (text: string) => text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "\uFFFD\uFFFD")

const isTable = (e: EntityContext): e is CommonEntityContext => e.entityContextType === EntityContextType.TABLE
const isQueryResult = (e: EntityContext): e is CommonEntityContext => e.entityContextType === EntityContextType.QUERY_RESULT

/** Upper limit of depth when following nested subqueries (they do not loop, but just in case). */
const MAX_DEPTH = 8

/** Cuts from the original string (before surrogates were replaced) at dt-sql-parser positions (endIndex is inclusive). */
type TextOf = (range: { startIndex: number; endIndex: number }) => string

/** Alias (the name after AS). */
const aliasOf = (e: EntityContext, textOf: TextOf) => {
    const alias = e._alias
    return alias ? SplitIdentPath(textOf(alias))?.[0] ?? null : null
}

/** Table in FROM (a name or a subquery) -> SqlSource. */
const toSource = (table: CommonEntityContext, depth: number, textOf: TextOf): SqlSource => {
    const alias = aliasOf(table, textOf)
    if (table.declareType === TableDeclareType.EXPRESSION) {
        const result = table.relatedEntities?.find(isQueryResult)
        return { path: null, alias, columns: result && depth < MAX_DEPTH ? toColumns(result, depth + 1, textOf) : [] }
    }
    return { path: SplitIdentPath(textOf(table.position)), alias, columns: null }
}

/**
 * Column list of a SELECT -> column names, matching the names PG gives (DerivedColumnName: an alias; a column reference takes its last name; a function call takes the function name;
 * `x::type`, `CAST(x AS type)` and `(x)` take the name of x; CASE is case; ARRAY is array). Other expressions (?column?) are not offered as candidates.
 */
const toColumns = (result: CommonEntityContext, depth: number, textOf: TextOf): SqlDerivedColumn[] => {
    const from = (result.relatedEntities ?? []).filter(isTable).map(t => toSource(t, depth, textOf))
    return (result.columns ?? []).flatMap((c: ColumnEntityContext): SqlDerivedColumn[] => {
        const alias = aliasOf(c, textOf)
        if (alias) { return [{ name: alias }] }
        const text = textOf(c.position).trim()
        if (c.declareType === ColumnDeclareType.ALL) {
            const qualifier = text === "*" ? [] : SplitIdentPath(text.replace(/\.\s*\*$/, ""))
            if (!qualifier) { return [] }
            return from.filter(s => !qualifier.length || SourceMatchesQualifier(s, qualifier)).map(expand => ({ expand }))
        }
        const name = DerivedColumnName(text)
        return name ? [{ name }] : []
    })
}

/**
 * Qualifier written before the cursor (["a", "B"] for `a."B".`). The part before the last `.` (not counting those inside quotes) is split into a list of names.
 * null if it cannot be read.
 */
const qualifierOf = (text: string): string[] | null => {
    const dot = SqlTokens(text).findLast(t => t.kind === "punct" && t.text === ".")
    return dot ? SplitIdentPath(text.slice(0, dot.start)) : []
}

class SqlCompletionWorker implements SqlCompletionWorkerApi {
    private readonly parser = new PostgreSQL()
    private readonly ctx: worker.IWorkerContext
    constructor(ctx: worker.IWorkerContext) { this.ctx = ctx }

    async caretContext(uri: string, position: { lineNumber: number; column: number }): Promise<SqlCaretContext | null> {
        const model = this.ctx.getMirrorModels().find(m => m.uri.toString() === uri)
        if (!model) { return null }
        const raw = model.getValue()
        const code = toBmp(raw)
        const textOf: TextOf = r => raw.slice(r.startIndex, r.endIndex + 1)
        const suggestions = this.parser.getSuggestionAtCaretPosition(code, position)
        if (!suggestions) { return null }

        const offset = this.offsetOf(raw, position)
        // Drop contexts whose qualifier cannot be read (such as a column context that is only "." for `FROM public.`).
        // Drop contexts of words that do not reach the cursor (the function / view context of public.t in `FROM public.t WH`), since they belong to a name that is already complete.
        const syntax = suggestions.syntax.flatMap(s => {
            const words = s.wordRanges
            if (words.length && words.at(-1)!.endIndex + 1 < offset) { return [] }
            const qualifier = words.length ? qualifierOf(raw.slice(words[0].startIndex, words.at(-1)!.endIndex + 1)) : []
            return qualifier ? [{ type: s.syntaxContextType, qualifier }] : []
        })

        // CTE: dt-sql-parser does not tie a name to its body, so pick up `WITH name AS (` of the cursor's statement (only those visible from the cursor).
        // The lexical scan works in UTF-16, so it uses the original string.
        const cteRanges = FindCtes(StatementTokensAt(SqlTokens(raw), offset)).filter(c => c.scopeStart <= offset && offset <= c.scopeEnd)
        // Columns of FROM tables / subqueries and CTEs are needed only when offering column candidates. getAllEntities parses the whole text again,
        // so it is not called for table or keyword contexts (for CTEs only the names are used).
        if (!syntax.some(s => s.type === "column")) {
            return { syntax, keywords: suggestions.keywords, sources: [], ctes: cteRanges.map(c => ({ name: c.name, columns: [] })) }
        }
        const entities = this.parser.getAllEntities(code, position) ?? []
        const sources = entities.filter(isTable).filter(e => e.isAccessible).map(t => toSource(t, 0, textOf))
        // Tie the outermost queryResult inside the parentheses of a CTE body (the first one for UNION; PG also decides column names from the first branch)
        const results = entities.filter(isQueryResult)
        const ctes = cteRanges.map((cte): SqlCte => {
            if (cte.columns) { return { name: cte.name, columns: cte.columns.map(name => ({ name })) } }
            const inner = results
                .filter(r => r.position.startIndex >= cte.bodyStart && r.position.endIndex < cte.bodyEnd)
                .sort((a, b) => a.belongStmt.scopeDepth - b.belongStmt.scopeDepth || a.position.startIndex - b.position.startIndex)[0]
            return { name: cte.name, columns: inner ? toColumns(inner, 1, textOf) : [] }
        })
        return { syntax, keywords: suggestions.keywords, sources, ctes }
    }

    /** Monaco position (column in UTF-16) -> position in the string. */
    private offsetOf(code: string, position: { lineNumber: number; column: number }) {
        let offset = 0
        for (let line = 1; line < position.lineNumber; line++) {
            const nl = code.indexOf("\n", offset)
            if (nl < 0) { break }
            offset = nl + 1
        }
        return offset + position.column - 1
    }
}

// The same steps as editor.worker: initialize with the first message, then start with the next message (createData) (createSqlWorker in sql_completion.ts)
self.onmessage = () => {
    initialize((ctx: worker.IWorkerContext) => new SqlCompletionWorker(ctx))
}
