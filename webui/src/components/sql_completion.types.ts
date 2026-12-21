// Cursor-position context that the completion worker (sql_completion.worker.ts) returns to the main thread.
// The result of dt-sql-parser is a large circular object, so the worker returns a tree with only what is needed to build candidates.
// All names are in the same form as PG resolves them (unquoted names are folded to lower case; the "..." quotes are removed).

import type { QueryCatalog } from "kazamap-shared/types/query_catalog"
import type { TableType } from "kazamap-shared/types/tables"

export interface SqlCaretContext {
    /** What can come at the cursor (syntaxContextType of dt-sql-parser) and the qualifier written before the cursor (["a", "B"] for `a."B".`). */
    syntax: { type: string; qualifier: string[] }[]
    /** Keywords that can come at the cursor. */
    keywords: string[]
    /** Tables and subqueries visible to the cursor's statement (written in FROM / JOIN). */
    sources: SqlSource[]
    /** CTEs of the cursor's statement. */
    ctes: SqlCte[]
}

export interface SqlSource {
    /** Name written in FROM (two parts for `schema.table`). null for a subquery. */
    path: string[] | null
    alias: string | null
    /** Columns of a subquery (null for a table or CTE name; the main thread looks them up from catalog and ctes). */
    columns: SqlDerivedColumn[] | null
}

/** Columns of a subquery or CTE. name is a column with a known name; expand is `*` or `x.*` (all columns of its source). */
export type SqlDerivedColumn = { name: string } | { expand: SqlSource }

export interface SqlCte {
    name: string
    columns: SqlDerivedColumn[]
}

/** Methods the worker exposes (proxy of createWebWorker). */
export interface SqlCompletionWorkerApi {
    /** position is a Monaco position (1-based; the column is in UTF-16). */
    caretContext(uri: string, position: { lineNumber: number; column: number }): Promise<SqlCaretContext | null>
}

/** Completion source passed to CodeEditor (query tab; the provider of sql_completion.ts looks it up per editor model). */
export interface SqlCompletionSource {
    catalog: QueryCatalog
    /** List of schemas to search for unqualified names (the one chosen in the editor; null means default_search_path of GET /queries/schemas). */
    searchPath: string[]
    /** Language of the manual (passed to PostgisManualUrl; ja / en). */
    locale: string
    labels: SqlCompletionLabels
}

/** Texts of the detail field (table.query.completion in locales). */
export interface SqlCompletionLabels {
    /** STRICT functions. */
    strict: string
    /** Functions that are not STRICT. */
    not_strict: string
    /** Heading of the manual link. */
    manual: string
    /** Tables hidden in the list. */
    hidden: string
    /** Names written with WITH. */
    cte: string
    /** Names of tables and subqueries written in FROM. */
    source: string
    /** Schema. */
    schema: string
    /** Number of overloads ({n}). */
    overloads: string
    /** Table type. */
    tableTypes: Record<TableType, string>
}
