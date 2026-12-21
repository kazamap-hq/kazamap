import { QuoteIdent, QuoteQualified } from "kazamap-shared/helpers/pg_ident"
import { PostgisManualUrl } from "kazamap-shared/helpers/postgis_manual"
import type { QueryCatalogFunction, QueryCatalogTable } from "kazamap-shared/types/query_catalog"
import * as monaco from "monaco-editor"
import type { SqlCaretContext, SqlCompletionSource, SqlCompletionWorkerApi, SqlCte, SqlSource } from "./sql_completion.types"
import SqlWorker from "./sql_completion.worker?worker"
import { MaxParenRun, SourceMatchesQualifier, SqlTokens } from "./sql_scan"

// SQL editor completion. Used from code_editor_impl.tsx (a lazily loaded chunk).
// - The context (table or column, alias, subquery, CTE) is determined by the completion worker (sql_completion.worker.ts, dt-sql-parser);
//   this file only builds candidates from the catalog (GET /queries/catalog, only what the effective role can see).
// - One provider is registered for pgsql, and the source (SetSqlCompletionSource) is looked up per editor model. Editors without a source
//   (the import transform editor, which is DuckDB SQL) get no completion.
// - The worker is created at the first completion (importing ?worker only loads a small constructor; the parser itself is loaded when it is instantiated).

/** Completion is given up when the number of consecutive opening parentheses exceeds this (dt-sql-parser becomes exponentially slow). */
const MAX_PAREN_RUN = 8

const sources = new Map<string, SqlCompletionSource>()

/** Sets the completion source of an editor model (null removes it). */
export const SetSqlCompletionSource = (model: monaco.editor.ITextModel, source: SqlCompletionSource | null) => {
    if (!source) {
        sources.delete(model.uri.toString())
        return
    }
    sources.set(model.uri.toString(), source)
    registerProvider()
}

let client: { web: monaco.editor.MonacoWebWorker<SqlCompletionWorkerApi>, ready: boolean, dispose: () => void } | null = null

/**
 * Upper limit (ms) of waiting for the worker to answer. If the chunk cannot be loaded (such as a 404 in a stale tab after a deploy), no answer ever comes and completion would stay stuck.
 * After the limit the worker is discarded and recreated at the next completion. Until the first answer the wait is longer, because the chunk (about 2 MB) has to be loaded.
 */
const WORKER_FIRST_TIMEOUT_MS = 30_000
const WORKER_TIMEOUT_MS = 10_000

/** Recreates the worker at the next completion (when it cannot be loaded, does not answer, or crashed). */
const resetWorker = () => {
    client?.dispose()
    client = null
}

/** The same steps as editor.worker (internal/common/workers.js of monaco-editor): send the initialize message and createData, then hand over. */
const workerClient = () => {
    if (!client) {
        const worker = new SqlWorker()
        worker.postMessage("ignore")
        worker.postMessage({})
        const web = monaco.editor.createWebWorker<SqlCompletionWorkerApi>({ worker })
        const current = {
            web,
            ready: false,
            dispose: () => {
                web.dispose()
                worker.terminate()
            },
        }
        worker.addEventListener("error", () => { if (client === current) { resetWorker() } })
        client = current
    }
    return client
}

/** Rejects if p does not settle within ms. */
const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("SQL completion worker timed out")), ms)
    p.then(v => { clearTimeout(timer); resolve(v) }, (e: unknown) => { clearTimeout(timer); reject(e) })
})

/**
 * The range to replace, and whether the user started writing with a ". If an unfinished "... (an unclosed quoted identifier) ends at the cursor,
 * replace from the opening " and include the " right after the cursor (Monaco's auto-close), so that choosing "road" at "ro|" does not give "road"".
 * Right after a closed "road" it is not an unfinished identifier.
 */
const replaceRange = (model: monaco.editor.ITextModel, position: monaco.Position): { range: monaco.IRange, quoted: boolean } => {
    const word = model.getWordUntilPosition(position)
    const before = model.getValueInRange(new monaco.Range(1, 1, position.lineNumber, position.column))
    const last = SqlTokens(before).at(-1)
    const start = last?.kind === "quoted" && last.open && last.end === before.length
        ? model.getPositionAt(model.getOffsetAt(position) - (last.end - last.start))
        : null
    // The range of a candidate must stay on one line (a Monaco rule; for a "..." spanning lines only the word is replaced)
    if (start && start.lineNumber === position.lineNumber) {
        const after = model.getLineContent(position.lineNumber)[position.column - 1]
        return {
            range: new monaco.Range(start.lineNumber, start.column, position.lineNumber, position.column + (after === "\"" ? 1 : 0)),
            quoted: true,
        }
    }
    return { range: new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn), quoted: false }
}

let registered = false
const registerProvider = () => {
    if (registered) { return }
    registered = true
    monaco.languages.registerCompletionItemProvider("pgsql", {
        triggerCharacters: ["."],
        provideCompletionItems: async (model, position, _context, token) => {
            const source = sources.get(model.uri.toString())
            if (!source) { return undefined }
            if (MaxParenRun(SqlTokens(model.getValue())) > MAX_PAREN_RUN) { return { suggestions: [] } }
            let ctx: SqlCaretContext | null
            const current = workerClient()
            try {
                ctx = await withTimeout((async () => {
                    const proxy = await current.web.withSyncedResources([model.uri])
                    // If the user kept typing and the previous request is no longer needed, do not have the worker parse
                    if (token.isCancellationRequested) { return null }
                    const result = await proxy.caretContext(model.uri.toString(), { lineNumber: position.lineNumber, column: position.column })
                    current.ready = true
                    return result
                })(), current.ready ? WORKER_TIMEOUT_MS : WORKER_FIRST_TIMEOUT_MS)
            } catch (e) {
                console.error("SQL_COMPLETION", e)
                if (client === current) { resetWorker() }
                return { suggestions: [] }
            }
            if (!ctx) { return { suggestions: [] } }
            const { range, quoted } = replaceRange(model, position)
            return { suggestions: new Builder(source, ctx, range, quoted).build() }
        },
    })
}

const K = monaco.languages.CompletionItemKind

/** Sort order (head of sortText). Monaco sorts items with the same degree of match in this order. */
const ORDER = { cte: "0", local: "1", qualified: "2", source: "3", hidden: "4", function: "5", schema: "6", keyword: "9" } as const

/** Puts text inside Markdown code (a name containing ` is treated as having none and gets ' instead). */
const code = (s: string) => `\`${s.replaceAll("`", "'")}\``

interface ResolvedColumn {
    name: string
    type: string | null
    comment: string | null
    /** Which table or subquery the column is from (detail field). */
    from: string
}

/** Upper limit of depth when following CTE expansion (a recursive CTE that selects itself with * would loop). */
const MAX_DEPTH = 8

class Builder {
    private readonly items = new Map<string, monaco.languages.CompletionItem>()
    /** Name -> the first schema in search_path that has it (tables that can be written without qualification). */
    private readonly firstSchema = new Map<string, string>()

    private readonly source: SqlCompletionSource
    private readonly ctx: SqlCaretContext
    private readonly range: monaco.IRange
    private readonly quoted: boolean

    constructor(source: SqlCompletionSource, ctx: SqlCaretContext, range: monaco.IRange, quoted: boolean) {
        this.source = source
        this.ctx = ctx
        this.range = range
        this.quoted = quoted
        for (const schema of source.searchPath) {
            for (const t of source.catalog.tables) {
                if (t.schema === schema && !this.firstSchema.has(t.name)) { this.firstSchema.set(t.name, schema) }
            }
        }
    }

    build() {
        const byType = new Map<string, string[]>()
        for (const s of this.ctx.syntax) { if (!byType.has(s.type)) { byType.set(s.type, s.qualifier) } }
        const tableQualifier = byType.get("table") ?? byType.get("view")
        if (tableQualifier) { this.addTables(tableQualifier) }
        const columnQualifier = byType.get("column")
        if (columnQualifier) { this.addColumns(columnQualifier) }
        const functionQualifier = byType.get("function")
        if (functionQualifier) { this.addFunctions(functionQualifier) }
        // No keyword comes after a qualifier (`x.`)
        if (this.ctx.syntax.every(s => !s.qualifier.length)) {
            for (const k of this.ctx.keywords) { this.add({ label: k, kind: K.Keyword, insertText: k, sortText: ORDER.keyword + k }) }
        }
        return [...this.items.values()]
    }

    private add(item: Omit<monaco.languages.CompletionItem, "range">) {
        const label = typeof item.label === "string" ? item.label : item.label.label
        const key = `${item.kind}\t${label}`
        if (this.items.has(key)) { return }
        // If the user started writing with a ", match against the text to insert ("road")
        this.items.set(key, { ...item, range: this.range, filterText: this.quoted ? item.insertText : label })
    }

    private tableItem(t: QueryCatalogTable, qualified: boolean) {
        const L = this.source.labels
        const label = qualified ? `${t.schema}.${t.name}` : t.name
        const columns = t.columns.slice(0, 50).map(c => `- ${code(c.name)} ${c.type}`).join("\n")
        this.add({
            label,
            kind: ["view", "mview"].includes(t.table_type) ? K.Interface : K.Struct,
            insertText: qualified ? QuoteQualified(t.schema, t.name) : QuoteIdent(t.name),
            detail: L.tableTypes[t.table_type] + (t.is_hidden ? ` · ${L.hidden}` : ""),
            documentation: { value: `${code(`${t.schema}.${t.name}`)}\n\n${columns}` },
            sortText: (t.is_hidden ? ORDER.hidden : qualified ? ORDER.qualified : ORDER.local) + label,
        })
    }

    /** After FROM: CTEs, tables (names only when resolvable through search_path) and schemas. After `schema.`, the tables of that schema. */
    private addTables(qualifier: string[]) {
        const { catalog, labels: L } = this.source
        if (qualifier.length === 1) {
            for (const t of catalog.tables) { if (t.schema === qualifier[0]) { this.tableItem(t, false) } }
            return
        }
        if (qualifier.length) { return }
        for (const cte of this.ctx.ctes) {
            this.add({ label: cte.name, kind: K.Reference, insertText: QuoteIdent(cte.name), detail: L.cte, sortText: ORDER.cte + cte.name })
        }
        for (const t of catalog.tables) { this.tableItem(t, this.firstSchema.get(t.name) !== t.schema) }
        for (const schema of new Set(catalog.tables.map(t => t.schema))) {
            this.add({ label: schema, kind: K.Module, insertText: QuoteIdent(schema), detail: L.schema, sortText: ORDER.schema + schema })
        }
    }

    /** Columns: without a qualifier, all columns of FROM plus the FROM names (aliases). After `x.`, the columns of x. */
    private addColumns(qualifier: string[]) {
        const L = this.source.labels
        const sources = this.ctx.sources.filter(s => !qualifier.length || SourceMatchesQualifier(s, qualifier))
        // Columns are in FROM order and definition order (not sorted by name)
        let seq = 0
        for (const s of sources) {
            for (const c of this.resolveColumns(s, 0)) {
                this.add({
                    label: c.name,
                    kind: K.Field,
                    insertText: QuoteIdent(c.name),
                    detail: c.type ?? c.from,
                    documentation: { value: [code(c.from), c.comment].filter(Boolean).join("\n\n") },
                    sortText: ORDER.local + String(seq++).padStart(6, "0"),
                })
            }
        }
        if (qualifier.length) { return }
        for (const s of this.ctx.sources) {
            const name = s.alias ?? s.path?.at(-1)
            if (name) { this.add({ label: name, kind: K.Variable, insertText: QuoteIdent(name), detail: L.source, sortText: ORDER.source + name }) }
        }
    }

    /** PostGIS functions (names only for schemas in search_path). After `schema.`, the functions of that schema. */
    private addFunctions(qualifier: string[]) {
        if (qualifier.length > 1) { return }
        for (const f of this.source.catalog.functions) {
            if (qualifier.length && f.schema !== qualifier[0]) { continue }
            const qualified = !qualifier.length && !this.source.searchPath.includes(f.schema)
            const label = qualified ? `${f.schema}.${f.name}` : f.name
            this.add({
                label,
                kind: K.Function,
                // Write function names without quotes (PG folds them to lower case; ST_Buffer stays readable)
                insertText: qualified ? `${QuoteIdent(f.schema)}.${f.name}` : f.name,
                detail: f.signatures.length > 1 ? `${f.schema} · ${this.source.labels.overloads.replace("{n}", String(f.signatures.length))}` : f.schema,
                documentation: { value: this.functionDoc(f) },
                sortText: ORDER.function + label,
            })
        }
    }

    /**
     * Detail field: link to the manual, handling of NULL, and the arguments and results listed per overload.
     * The NULL handling is written once if it is the same for all definitions (otherwise per definition).
     */
    private functionDoc(f: QueryCatalogFunction) {
        const { catalog, locale, labels: L } = this.source
        const strictText = (strict: boolean) => strict ? L.strict : L.not_strict
        const uniform = f.signatures.every(s => s.strict === f.signatures[0]?.strict)
        const version = catalog.postgis_version
        const head = [
            version && f.pages.length ? `${L.manual}: ${f.pages.map(p => `[${p}](${PostgisManualUrl(version, locale, p)})`).join(" · ")}` : null,
            uniform && f.signatures.length ? strictText(f.signatures[0].strict) : null,
        ].filter(Boolean)
        const signatures = f.signatures.map(s => {
            const args = splitArgs(s.args)
            const call = s.args.length > 40 ? `${f.name}(\n${args.map(a => `  ${a}`).join(",\n")}\n)` : `${f.name}(${s.args})`
            return ["```", `${call} → ${s.result}`, "```", uniform ? null : strictText(s.strict)].filter(Boolean).join("\n")
        })
        return [...head, ...signatures].join("\n\n")
    }

    /** Columns of tables, subqueries and CTEs in FROM. */
    private resolveColumns(s: SqlSource, depth: number): ResolvedColumn[] {
        if (depth > MAX_DEPTH) { return [] }
        if (s.columns) {
            const from = s.alias ?? "(…)"
            return s.columns.flatMap(c => "name" in c ? [{ name: c.name, type: null, comment: null, from }] : this.resolveColumns(c.expand, depth + 1))
        }
        const path = s.path ?? []
        const cte = path.length === 1 ? this.ctx.ctes.find(c => c.name === path[0]) : undefined
        if (cte) { return this.cteColumns(cte, depth) }
        const table = this.lookupTable(path)
        if (!table) { return [] }
        return table.columns.map(c => ({ name: c.name, type: c.type, comment: c.comment, from: `${table.schema}.${table.name}` }))
    }

    private cteColumns(cte: SqlCte, depth: number): ResolvedColumn[] {
        return cte.columns.flatMap(c => "name" in c
            ? [{ name: c.name, type: null, comment: null, from: cte.name }]
            : this.resolveColumns(c.expand, depth + 1))
    }

    /** Name written in FROM -> catalog table (resolved through search_path when not qualified). */
    private lookupTable(path: string[]) {
        const [schema, name] = path.length >= 2 ? path.slice(-2) : [this.firstSchema.get(path[0] ?? ""), path[0]]
        return schema ? this.source.catalog.tables.find(t => t.schema === schema && t.name === name) : undefined
    }
}

/** Splits the pg_get_function_arguments string by argument (not at commas inside parentheses or strings). */
const splitArgs = (args: string) => {
    const parts: string[] = []
    let depth = 0
    let quoted = false
    let begin = 0
    for (let i = 0; i < args.length; i++) {
        const c = args[i]
        if (c === "'") { quoted = !quoted }
        else if (quoted) { continue }
        else if (c === "(") { depth++ }
        else if (c === ")") { depth-- }
        else if (c === "," && depth === 0) {
            parts.push(args.slice(begin, i).trim())
            begin = i + 1
        }
    }
    parts.push(args.slice(begin).trim())
    return parts.filter(Boolean)
}
