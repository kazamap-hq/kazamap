// Validation of transform SQL (transform of the Plan, tier 1 of SQL safety). The server read.ts and the web UI preview use the same rules.
// Must not depend on Node APIs (queries to DuckDB are passed in by the caller).
//
// SECURITY (transform SQL validation): SQL written by the user is applied to "the read result (source)" in the import DuckDB (a child process).
// No parser of our own is written. DuckDB's own parser (json_serialize_sql) gives an AST, and only the following passes:
// - One statement, SELECT only (json_serialize_sql turns anything but SELECT into an error, so COPY, SET, ATTACH, INSTALL, PRAGMA and the like stop here).
// - FROM may name only source and the CTE names inside that SQL (names qualified by schema or catalog are rejected).
// - Table functions (read_csv, read_text, ST_Read, query, ...) are rejected. Every way to read a file is a table function
//   (passing a VRT to ST_Read lets GDAL open other files).
// - Parameters (? / $1) are rejected (they would shift the order of the bind parameters of the import SQL).
// - Functions other than DENIED_FUNCTIONS are allowed (denied: those that read settings, such as current_setting).
// What is actually run is not the user's string but the SQL DuckDB rebuilds from the AST (json_deserialize_sql), and that SQL is validated once more
// (so comments and a trailing ; cannot break the outer SQL, and what was validated is what runs).
// Defense in depth: on the server it runs inside the DuckDB sandbox (allowed_directories and enable_external_access = false and lock_configuration = true in
// api/src/manager/ingest/duckdb.ts), under memory and time limits, in a child process. It never touches the DB.

/** Name that refers to the read result inside transform SQL */
export const TRANSFORM_SOURCE = "source"

/** SQL to AST (a JSON string). One argument (VARCHAR) */
export const TRANSFORM_SERIALIZE_SQL = "SELECT json_serialize_sql(CAST(? AS VARCHAR)) AS j"
/** AST to SQL. One argument (a JSON string) */
export const TRANSFORM_DESERIALIZE_SQL = "SELECT json_deserialize_sql(CAST(? AS JSON)) AS s"

export type TransformErrorReason =
    /** Syntax error, or a statement other than SELECT */
    | "syntax"
    /** Two or more statements */
    | "multiple_statements"
    /** A table other than source and CTEs, or a table function */
    | "forbidden_table"
    /** A denied function */
    | "forbidden_function"
    /** A parameter (? / $1) */
    | "parameter"

export class TransformError extends Error {
    readonly reason: TransformErrorReason
    readonly detail: string | undefined
    constructor(reason: TransformErrorReason, detail?: string) {
        super(detail ? `${reason}: ${detail}` : reason)
        this.reason = reason
        this.detail = detail
    }
}

/** What may be put in FROM (type of TableRef and QueryNode in the AST). The set may change, so check it with includes */
const ALLOWED_REFS = ["BASE_TABLE", "SUBQUERY", "JOIN", "EMPTY", "EXPRESSION_LIST", "PIVOT", "SELECT_NODE", "SET_OPERATION_NODE", "RECURSIVE_CTE_NODE", "CTE_NODE"]
/** Rejected explicitly (rejected even when they appear in a form without sample) */
const FORBIDDEN_REFS = ["TABLE_FUNCTION", "SHOW_REF", "COLUMN_DATA", "DELIM_GET"]
/** Denied functions (lowercase): those that read settings (such as the temp directory path) */
const DENIED_FUNCTIONS = ["current_setting", "getenv", "getvariable"]

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const isObject = (v: Json): v is { [key: string]: Json } => v !== null && typeof v === "object" && !Array.isArray(v)

/**
 * Validates the result of json_serialize_sql. Throws TransformError if it does not pass.
 * CTE names are decided by carrying the scope along (the same name outside the scope resolves to a catalog table in DuckDB, because the import DuckDB also has default views
 * such as pg_settings and duckdb_databases): the body of the i-th CTE sees only the earlier CTEs, and itself if recursive (RECURSIVE_CTE_NODE).
 * The body of a node that has CTEs sees all of them.
 */
export const CheckTransformAst = (json: string) => {
    let root: Json
    try {
        root = JSON.parse(json) as Json
    } catch {
        throw new TransformError("syntax", "invalid AST")
    }
    if (!isObject(root)) { throw new TransformError("syntax", "invalid AST") }
    if (root.error !== false) {
        throw new TransformError("syntax", typeof root.error_message === "string" ? root.error_message : undefined)
    }
    const statements = Array.isArray(root.statements) ? root.statements : []
    if (statements.length === 0) { throw new TransformError("syntax", "empty") }
    if (statements.length > 1) { throw new TransformError("multiple_statements") }

    const walk = (v: Json, scope: ReadonlySet<string>) => {
        if (Array.isArray(v)) { v.forEach(e => walk(e, scope)); return }
        if (!isObject(v)) { return }
        const map = isObject(v.cte_map) && Array.isArray(v.cte_map.map) ? v.cte_map.map : null
        if (map && map.length > 0) {
            const inner = new Set(scope)
            for (const e of map) {
                if (!isObject(e) || typeof e.key !== "string") { throw new TransformError("syntax", "invalid AST") }
                const name = e.key.toLowerCase()
                const recursive = isObject(e.value) && isObject(e.value.query) && isObject(e.value.query.node) && e.value.query.node.type === "RECURSIVE_CTE_NODE"
                walk(e.value, recursive ? new Set([...inner, name]) : inner)
                inner.add(name)
            }
            const { cte_map: _cteMap, ...rest } = v
            walk(rest, inner)
            return
        }
        const type = typeof v.type === "string" ? v.type : null
        if (type && FORBIDDEN_REFS.includes(type)) {
            throw new TransformError("forbidden_table", type === "TABLE_FUNCTION" ? functionName(v.function) ?? type : type)
        }
        if (type && "sample" in v && !ALLOWED_REFS.includes(type)) {
            throw new TransformError("forbidden_table", type)
        }
        if (type === "BASE_TABLE") {
            const name = typeof v.table_name === "string" ? v.table_name : ""
            if (v.schema_name || v.catalog_name || !scope.has(name.toLowerCase())) {
                throw new TransformError("forbidden_table", [v.catalog_name, v.schema_name, name].filter(Boolean).join("."))
            }
        }
        if (v.class === "PARAMETER") { throw new TransformError("parameter") }
        if (v.class === "FUNCTION") {
            const name = (functionName(v) ?? "").toLowerCase()
            if (DENIED_FUNCTIONS.includes(name)) { throw new TransformError("forbidden_function", name) }
        }
        Object.values(v).forEach(e => walk(e, scope))
    }
    walk(statements, new Set([TRANSFORM_SOURCE]))
}

const functionName = (v: Json): string | null => isObject(v) && typeof v.function_name === "string" ? v.function_name : null

/**
 * Validates the user's transform SQL and returns the SQL that may be run (rebuilt from the AST).
 * scalar is a query that returns a value of one row and one column as a string (run TRANSFORM_SERIALIZE_SQL / TRANSFORM_DESERIALIZE_SQL with one argument).
 */
export const CanonicalTransformSql = async (sql: string, scalar: (query: string, param: string) => Promise<string>): Promise<string> => {
    const ast = await scalar(TRANSFORM_SERIALIZE_SQL, sql)
    CheckTransformAst(ast)
    const canonical = await scalar(TRANSFORM_DESERIALIZE_SQL, ast)
    // The rebuilt SQL is checked with the same rules (this is what is run)
    CheckTransformAst(await scalar(TRANSFORM_SERIALIZE_SQL, canonical))
    return canonical
}

/**
 * A read (readerSql, to put in a FROM clause) with the transform applied. canonical is the result of CanonicalTransformSql.
 * The user's SQL is placed in a subquery, so both its own WITH and the outer source can be used. Bind parameters are only inside readerSql.
 */
export const TransformRelationSql = (readerSql: string, canonical: string) =>
    `(WITH ${TRANSFORM_SOURCE} AS (SELECT * FROM ${readerSql}) SELECT * FROM (${canonical}) AS kz_transform) AS kz_transformed`
