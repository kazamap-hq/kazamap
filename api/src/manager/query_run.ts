import _ from "ansuko"
import { parse } from "libpg-query"
import pg from "pg"
import { AbandonClient, IsQueryReadTimeout, Query, Rows, WrapQueryError, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import {
    QUERY_LIMIT_DEFAULT, QUERY_LIMIT_MAX, QUERY_LIMIT_MIN, QUERY_RESULT_MAX_BYTES_DEFAULT, QUERY_SQL_MAX_LENGTH,
    QueryColumn, QueryColumnKind, QueryErrorDetail, QueryErrorReason, QueryRunResult, QuerySort, QueryWriteEffect, QueryWriteResult,
} from "kazamap-shared/types/queries"

// Query tab: runs the user's SQL in one go, up to the row limit (nothing is materialized).
//
// SECURITY (SQL sandbox): how the user's SQL is handled.
// - The only privilege boundary is the connection role. This file does not inspect the SQL to protect anything.
//   Splitting statements with libpg-query only returns "one statement only" and "SELECT-shaped (wrappable) only" early and clearly (UX);
//   it is not a line of defense.
// - The user's SQL is never rewritten, only wrapped: `SELECT <columns> FROM (\n<SQL>\n) AS q(c1, c2, ...) LIMIT <limit + 1>`.
//   Column names can repeat (SELECT a.id, b.id), so columns are renamed by position with the alias list and referenced that way.
//   The trailing newline keeps the closing parenthesis out of a `--` comment at the end of the SQL.
//   LIMIT is written as an integer validated on the server (no bound value, so it cannot clash with $1 in the user's SQL).
// - Column types come from the field type oids of a first LIMIT 0 run (the user's SQL runs twice; LIMIT 0 reads no rows).
// - The shared Query helper is called with expandSchema: false (so `$T{` and the like in the user's SQL are not rewritten).
// - Functions are qualified with the PostGIS schema (so functions on the user's search_path cannot replace them).
// - Result size is bounded by row count (limit) and JSON size (max_result_bytes). Runs in one Execute, counts the size as each row
//   arrives and drops rows past the limit (at most limit + 1 rows sit in api memory; see readUserRows).
// When changing: keep the wrap-only rule, the extended protocol and the single Execute.

export class QueryRunError extends Error {
    constructor(public reason: QueryErrorReason, public statusCode: number, public pgMessage?: string, public detail?: QueryErrorDetail) {
        super(reason)
    }
}

/** One statement of the user's SQL and where it starts in the original SQL (in characters, 0-based) */
export interface UserStatement {
    text: string
    offset: number
    /** Whether there is a top-level ORDER BY (for UNION and the like, one on the whole). null if it could not be parsed (QueryRunResult.ordered) */
    ordered: boolean | null
    /**
     * read: wrapped and run. write: run once unwrapped, then COMMIT (only with SplitUserSql's allowWrite).
     * SQL that could not be parsed is read (PG rejects writes under READ ONLY).
     */
    kind: "read" | "write"
    /** libpg-query statement type (SelectStmt, InsertStmt, CreateStmt, ...). null if it could not be parsed */
    stmtType: string | null
    /** SELECT ... INTO (creates a table; stmtType stays SelectStmt, so NeedsRescan checks this separately) */
    selectInto: boolean
    /** What remains after running on the write path (QueryWriteResult.effect; the screen words it differently). none for read */
    effect: QueryWriteEffect
}

/** Statements that change data (on the write path, these alone do not change a table's shape, so no rescan) */
const DML_STMT_TYPES = ["InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"]
/**
 * Statements not followed by a rescan on the write path (DML, read-only, session operations). Anything else (DDL, GRANT, COMMENT, CALL,
 * DO, ...) can change a table's shape or visibility, so it rescans (rescanning too often is harmless; missing one hides the change
 * until GET /tables rescans).
 */
const NO_RESCAN_STMT_TYPES = [
    ...DML_STMT_TYPES, "SelectStmt", "ExplainStmt", "VariableShowStmt", "VariableSetStmt", "TruncateStmt", "LockStmt",
    "PrepareStmt", "ExecuteStmt", "DeallocateStmt", "NotifyStmt", "ListenStmt", "UnlistenStmt", "DiscardStmt", "DeclareCursorStmt",
]
/**
 * SECURITY (SQL sandbox): statements not run even on the write path (transaction control). A user COMMIT would leave SET LOCAL ROLE,
 * and kazamap's own COMMIT would then follow outside it.
 */
const UNSUPPORTED_STMT_TYPES = ["TransactionStmt"]

/**
 * Statements that change nothing (they run on the write path, but nothing remains after COMMIT) and statements that change only the session
 * (the connection is discarded after COMMIT, so nothing carries to the next run). Anything else is commit (may change data or definitions).
 * EXPLAIN runs the inner statement only with ANALYZE, so effectOf looks at it.
 */
const NO_EFFECT_STMT_TYPES = ["VariableShowStmt"]
const SESSION_EFFECT_STMT_TYPES = ["VariableSetStmt", "DiscardStmt", "PrepareStmt", "DeallocateStmt", "ListenStmt", "UnlistenStmt", "DeclareCursorStmt"]
/** Values that turn EXPLAIN's ANALYZE off (`ANALYZE false`, `off`, `0`, ...). Unreadable values count as ANALYZE on (the COMMIT side) */
const OFF_WORDS = ["false", "off", "no", "0"]

/** effect of a statement on the write path. When unsure, falls to commit (shown as "committed") */
const effectOf = (stmtType: string | null, stmt: Record<string, unknown> | undefined): QueryWriteEffect => {
    if (NO_EFFECT_STMT_TYPES.includes(stmtType ?? "")) { return "none" }
    if (SESSION_EFFECT_STMT_TYPES.includes(stmtType ?? "")) { return "session" }
    if (stmtType !== "ExplainStmt") { return "commit" }
    const options = ((stmt?.ExplainStmt as { options?: { DefElem?: { defname?: string, arg?: { String?: { sval?: string }, Integer?: { ival?: number } } } }[] })?.options) ?? []
    const analyze = options.find(o => o.DefElem?.defname === "analyze")?.DefElem
    if (!analyze) { return "none" }
    const arg = analyze.arg
    const off = arg?.String ? OFF_WORDS.includes((arg.String.sval ?? "").toLowerCase()) : arg?.Integer ? !arg.Integer.ival : false
    return off ? "none" : "commit"
}

/** Whether to rescan tables after a write statement */
export const NeedsRescan = (stmt: UserStatement): boolean =>
    stmt.kind === "write" && (stmt.selectInto || !NO_RESCAN_STMT_TYPES.includes(stmt.stmtType ?? ""))

/** Whether the tree has a node named by one of keys (detects data-changing WITH). Not recursive, for the same reason as firstParamRef */
const containsNode = (root: unknown, keys: string[]): boolean => {
    const stack: unknown[] = [root]
    while (stack.length) {
        const node = stack.pop()
        if (!node || typeof node !== "object") { continue }
        for (const [k, v] of Object.entries(node)) {
            if (keys.includes(k)) { return true }
            stack.push(v)
        }
    }
    return false
}

type ParamRef = { number: number, location: number }

/**
 * The earliest ParamRef ($1 and the like) in the tree (location is in bytes). null if none.
 * Not recursive: deep nesting that libpg-query still parses (thousands of `NOT NOT ... true`) would overflow the JS stack and return 500.
 */
const firstParamRef = (root: unknown): ParamRef | null => {
    let first: ParamRef | null = null
    const stack: unknown[] = [root]
    while (stack.length) {
        const node = stack.pop()
        if (!node || typeof node !== "object") { continue }
        for (const [k, v] of Object.entries(node)) {
            if (k !== "ParamRef") {
                stack.push(v)
                continue
            }
            const ref = { number: (v as Partial<ParamRef>)?.number ?? 0, location: (v as Partial<ParamRef>)?.location ?? 0 }
            if (!first || ref.location < first.location) { first = ref }
        }
    }
    return first
}

/**
 * Parameters ($1 and the like) are not supported (there is no way to pass values). position is the 1-based character position in the
 * original SQL (as in PG). message matches PG's 42P02 text, because the web UI uses it for the editor's error mark and position.
 */
const parametersNotSupported = (position: number | null, code: string, message: string) =>
    new QueryRunError("parameters_not_supported", 400, message, { code, position, hint: null })

/**
 * Takes one statement out of the user's SQL. libpg-query positions are in bytes, so it slices the UTF-8 bytes.
 * If parsing fails (a syntax error, or syntax from a PG newer than libpg-query), only trailing ; are dropped and PG decides
 * (PG returns the error with a position).
 * Parameters ($1 and the like) become parameters_not_supported with a position before running: the SQL is sent with the extended
 * protocol, so leaving it to PG gives 08P01 "bind message supplies 0 parameters..." with no position
 * (for SQL that could not be parsed, ToQueryError translates that).
 * allowWrite (query tab of a user allowed to write): non-SELECT statements, and SELECTs with a data-changing WITH, INTO or FOR UPDATE,
 * come back as kind: "write" instead of not_a_query. Transaction control is unsupported_statement. Without allowWrite, only SELECT.
 * SECURITY (SQL sandbox): this check only picks how to run the statement; it is not a line of defense
 * (for users who cannot write, PG rejects writes under READ ONLY).
 */
export const SplitUserSql = async (sql: unknown, { allowWrite = false }: { allowWrite?: boolean } = {}): Promise<UserStatement> => {
    if (typeof sql !== "string") { throw new QueryRunError("invalid_body", 400) }
    if (!sql.trim()) { throw new QueryRunError("empty_sql", 400) }
    if (sql.length > QUERY_SQL_MAX_LENGTH) { throw new QueryRunError("sql_too_long", 400) }
    let stmts: { stmt?: Record<string, unknown>, stmt_location?: number, stmt_len?: number }[]
    try {
        stmts = ((await parse(sql)) as { stmts?: typeof stmts })?.stmts ?? []
    } catch {
        return { text: sql.replace(/[\s;]+$/, ""), offset: 0, ordered: null, kind: "read", stmtType: null, selectInto: false, effect: "none" }
    }
    if (stmts.length === 0) { throw new QueryRunError("empty_sql", 400) }
    if (stmts.length > 1) { throw new QueryRunError("multiple_statements", 400) }
    const [only] = stmts
    const stmtType = only.stmt ? Object.keys(only.stmt)[0] ?? null : null
    if (!only.stmt || (stmtType !== "SelectStmt" && !allowWrite)) { throw new QueryRunError("not_a_query", 400) }
    if (UNSUPPORTED_STMT_TYPES.includes(stmtType ?? "")) { throw new QueryRunError("unsupported_statement", 400) }
    // COPY ... FROM STDIN / TO STDOUT (COPY without a file name): there is nothing to send or receive the data
    // (node-pg sends CopyFail, and PG's 57014 looked like a timeout). COPY with a server file or PROGRAM is left to PG's privileges.
    if (stmtType === "CopyStmt" && !(only.stmt.CopyStmt as { filename?: string } | undefined)?.filename) { throw new QueryRunError("unsupported_statement", 400) }
    const select = only.stmt.SelectStmt as { sortClause?: unknown[], intoClause?: unknown, lockingClause?: unknown[] } | undefined
    const kind = stmtType !== "SelectStmt"
        || (allowWrite && (!!select?.intoClause || !_.isEmpty(select?.lockingClause) || containsNode(select, DML_STMT_TYPES)))
        ? "write" : "read"
    const bytes = Buffer.from(sql, "utf-8")
    const param = firstParamRef(only.stmt)
    if (param) {
        const position = bytes.subarray(0, param.location).toString("utf-8").length + 1
        throw parametersNotSupported(position, "42P02", `there is no parameter $${param.number}`)
    }
    const start = only.stmt_location ?? 0
    const end = only.stmt_len ? start + only.stmt_len : bytes.length
    const head = bytes.subarray(0, start).toString("utf-8")
    // Leading whitespace and comments are part of the statement; that is fine (positions still line up)
    return {
        text: bytes.subarray(start, end).toString("utf-8"), offset: head.length, ordered: kind === "read" ? !_.isEmpty(select?.sortClause) : null, kind, stmtType,
        selectInto: !!select?.intoClause,
        effect: kind === "write" ? effectOf(stmtType, only.stmt) : "none",
    }
}

/** PG version of libpg-query's grammar (the major of libpg-query in api/package.json; bump this with libpg-query) */
export const SQL_PARSER_PG_MAJOR = 17

/**
 * Checks only the syntax first (POST /queries/parse), so a syntax error is reported before the write confirmation dialog, without it.
 * Does not run anything. Without errors, returns the statement count (null if unreadable); otherwise error is a query_error shaped like
 * PG's syntax error (42601), with position as a 1-based character position (libpg-query's cursorPosition is 0-based).
 * Whether to treat it as an error when the database is newer than libpg-query is up to the caller.
 */
export const CheckUserSqlSyntax = async (sql: string): Promise<{ error: QueryRunError } | { error: null, statements: number | null }> => {
    try {
        const r = await parse(sql) as { stmts?: unknown[] } | null
        return { error: null, statements: r?.stmts?.length ?? 0 }
    } catch (e) {
        const d = (e as { sqlDetails?: { message?: string, cursorPosition?: number } })?.sqlDetails
        if (!d) { return { error: null, statements: null } }
        return { error: new QueryRunError("query_error", 400, d.message, { code: "42601", position: (d.cursorPosition ?? 0) + 1, hint: null }) }
    }
}

/** Validates limit in the body (default when omitted) */
export const ParseLimit = (limit: unknown): number => {
    if (_.isNil(limit)) { return QUERY_LIMIT_DEFAULT }
    const n = typeof limit === "number" ? limit : NaN
    if (!Number.isInteger(n) || n < QUERY_LIMIT_MIN || n > QUERY_LIMIT_MAX) { throw new QueryRunError("invalid_limit", 400) }
    return n
}

/** Validates offset in the body (lazy load; 0 when omitted). Below QUERY_LIMIT_MAX, since nothing past the row limit is read */
export const ParseOffset = (offset: unknown): number => {
    if (_.isNil(offset)) { return 0 }
    const n = typeof offset === "number" ? offset : NaN
    if (!Number.isInteger(n) || n < 0 || n >= QUERY_LIMIT_MAX) { throw new QueryRunError("invalid_offset", 400) }
    return n
}

/** Validates only the shape of sort in the body (the column position and kind are checked in RunUserQuery once columns are known) */
export const ParseSort = (sort: unknown): QuerySort | null => {
    if (_.isNil(sort)) { return null }
    const v = sort as Partial<QuerySort>
    if (typeof sort !== "object" || !Number.isInteger(v.column) || typeof v.desc !== "boolean"
        || !_.isEmpty(_.omit(sort as object, ["column", "desc"]))) {
        throw new QueryRunError("invalid_sort", 400)
    }
    return { column: v.column!, desc: v.desc }
}

/** Kinds that cannot be sorted on the server (geometry / geography and bytea have no comparison operator, or it means nothing) */
const UNSORTABLE_KINDS: QueryColumnKind[] = ["geometry", "binary"]

const ident = (s: string) => pg.escapeIdentifier(s)
/** Head of the wrapping SQL (its length is the user's SQL position in characters; the wrapping is ASCII only) */
const WRAP_HEAD = (select: string) => `SELECT ${select} FROM (\n`
const alias = (i: number) => `c${i + 1}`

/**
 * Runs the wrapped SQL and translates PG errors into query tab responses (positions are mapped back into the user's SQL).
 * SECURITY (SQL sandbox): sent with queryMode: "extended" (extended protocol). node-pg sends queries without values over the simple
 * protocol, which accepts several statements. When SplitUserSql fails to parse and the raw SQL is wrapped, SQL such as
 * `select 1) as x; commit; <anything>; select * from (select 1` becomes valid multiple statements after wrapping, and its COMMIT
 * leaves READ ONLY and SET LOCAL ROLE, so it could write as the connection role. With the extended protocol PG rejects it with 42601.
 * When changing: never send the wrapped SQL over the simple protocol.
 */
const runWrapped = async (client: pgClient, stmt: UserStatement, head: string, tail: string) => {
    const text = `${head}${stmt.text}\n${tail}`
    try {
        return await Query({ text, expandSchema: false, queryMode: "extended" }, client, true) as pg.QueryResult
    } catch (e) {
        throw ToQueryError(e, stmt, head.length)
    }
}

/** Translates a PG error wrapped by the shared helper (JSON in message). headLength: characters before the user's SQL in the wrapped SQL */
export const ToQueryError = (e: unknown, stmt: UserStatement, headLength: number): unknown => {
    if (e instanceof QueryRunError) { return e }
    const err = _.parseJSON((e as Error)?.message) as { message?: string, code?: string, pg_position?: string, hint?: string } | null
    if (!err?.code) { return e }
    // Parameters in SQL that could not be parsed (the value count does not match at the extended protocol's Bind). Same reason as SplitUserSql
    if (err.code === "08P01" && /^bind message supplies \d+ parameters/.test(err.message ?? "")) {
        return parametersNotSupported(null, err.code, err.message!)
    }
    const pos = Number(err.pg_position)
    const inner = Number.isInteger(pos) ? pos - headLength : NaN
    const detail: QueryErrorDetail = {
        code: err.code,
        position: inner >= 1 && inner <= stmt.text.length ? inner + stmt.offset : null,
        hint: err.hint ?? null,
    }
    // 57014 comes for timeouts and also for cancellation (CancelRequest, pg_cancel_backend). The message tells them apart, so a statement
    // stopped by a database connection change is not shown as a timeout. If the server's lc_messages is not English, it stays a timeout.
    const [reason, status]: [QueryErrorReason, number] =
        err.code === "57014" && /due to user request/.test(err.message ?? "") ? ["canceled", 503]
            : err.code === "57014" ? ["statement_timeout", 504]
            : err.code === "42501" ? ["permission_denied", 403]
                : err.code === "25006" ? ["read_only", 400]
                    : ["query_error", 400]
    return new QueryRunError(reason, status, err.message, detail)
}

interface ColumnType {
    i: number
    type: string
    category: string
    geo: "geometry" | "geography" | null
}

// Column type name (format_type), category, and whether it is PostGIS geometry / geography. $1 = type oids, $2 = typmods, $3 = PostGIS schema.
// Two-argument unnest is not qualified: the parser turns it into pg_catalog.unnest (same as TYPE_NAMES_SQL in layer_stats.ts).
// int is a keyword and always means int4. oid is looked up on search_path, so it is qualified: on the write path this runs after the
// user's statement in the same session, where a set_config in RETURNING may have changed search_path.
const COLUMN_TYPES_SQL = `
SELECT u.i::int - 1 AS i, pg_catalog.format_type(u.o, NULLIF(u.m, -1)) AS type, t.typcategory AS category,
       CASE WHEN n.nspname = $3 AND t.typname IN ('geometry', 'geography') THEN t.typname END AS geo
FROM unnest($1::pg_catalog.oid[], $2::int[]) WITH ORDINALITY AS u(o, m, i)
LEFT JOIN pg_catalog.pg_type t ON t.oid = u.o
LEFT JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
ORDER BY u.i
`

const OID = { bool: 16, bytea: 17, int8: 20, int2: 21, int4: 23, json: 114, float4: 700, float8: 701, timestamptz: 1184, numeric: 1700, jsonb: 3802 }

const kindOf = (oid: number, t: ColumnType): QueryColumnKind =>
    t.geo ? "geometry"
        : oid === OID.bytea ? "binary"
            : [OID.int2, OID.int4].includes(oid) ? "integer"
                : [OID.int8, OID.numeric].includes(oid) ? "decimal"
                    : [OID.float4, OID.float8].includes(oid) ? "float"
                        : oid === OID.bool ? "boolean"
                            : [OID.json, OID.jsonb].includes(oid) ? "json"
                                : oid === OID.timestamptz ? "timestamptz"
                                    // D: date/time, T: interval (returned as text, since node-pg would turn them into Date or objects)
                                    : ["D", "T"].includes(t.category) ? "datetime"
                                        : "other"

/** One column of the SELECT (references q.cN). The value shape follows QueryColumnKind */
const selectExpr = (i: number, kind: QueryColumnKind, geo: ColumnType["geo"], postgis: string | null): string => {
    const c = `q.${ident(alias(i))}`
    if (kind === "geometry" && postgis) {
        const fn = (name: string) => `${ident(postgis)}.${name}`
        const g = geo === "geography" ? `${c}::${fn("geometry")}` : c
        // With SRID 0 or one missing from spatial_ref_sys it cannot go on the map (geojson is null). Others are transformed to 4326
        return `CASE WHEN ${c} IS NULL THEN NULL ELSE pg_catalog.json_build_object(
            'type', ${fn("geometrytype")}(${g}), 'points', ${fn("st_npoints")}(${g}), 'srid', ${fn("st_srid")}(${g}),
            'geojson', CASE
                WHEN ${fn("st_srid")}(${g}) = 4326 THEN ${fn("st_asgeojson")}(${g}, 7)::json
                WHEN EXISTS (SELECT 1 FROM ${fn("spatial_ref_sys")} s WHERE s.srid = ${fn("st_srid")}(${g}))
                    THEN ${fn("st_asgeojson")}(${fn("st_transform")}(${g}, 4326), 7)::json
            END) END`
    }
    if (kind === "binary") {
        return `CASE WHEN ${c} IS NULL THEN NULL ELSE pg_catalog.json_build_object('bytes', pg_catalog.octet_length(${c})) END`
    }
    if (["float", "datetime", "timestamptz"].includes(kind)) {
        return `${c}::text`
    }
    return c
}

export interface DescribedQuery {
    columns: QueryColumn[]
    geo: ColumnType["geo"][]
}

/**
 * Runs the user's SQL with LIMIT 0 to get the columns (names and types).
 * client must already be in BEGIN, with the guard and role switch applied.
 */
export const DescribeUserQuery = async (client: pgClient, stmt: UserStatement, postgis: string | null): Promise<DescribedQuery> => {
    const res = await runWrapped(client, stmt, WRAP_HEAD("*"), ") AS q LIMIT 0")
    const fields = res.fields ?? []
    const types = fields.length
        ? await Rows<ColumnType>(COLUMN_TYPES_SQL, [fields.map(f => f.dataTypeID), fields.map(f => f.dataTypeModifier), postgis ?? ""], client) ?? []
        : []
    const columns = fields.map((f, i): QueryColumn => {
        const t = types[i] ?? { i, type: String(f.dataTypeID), category: "X", geo: null }
        return { name: f.name, type: t.type, type_oid: f.dataTypeID, kind: kindOf(f.dataTypeID, t) }
    })
    return { columns, geo: fields.map((_f, i) => types[i]?.geo ?? null) }
}

/** Column alias list (`q(c1, c2, ...)`). No aliases when there are no columns (`q()` is a syntax error) */
export const AliasList = (n: number) => n ? `(${_.range(0, n).map(i => ident(alias(i))).join(", ")})` : ""
/** Reference to a column of the wrapped SQL (also used in SQL passed to tile-server) */
export const ColumnRef = (i: number) => `q.${ident(alias(i))}`

/**
 * Outer ORDER BY (sorting for lazy load, done on the server). Columns are given by position and reference q.cN (the user's SQL is not
 * rewritten). json has no comparison operator, so it sorts as text (same as client-side sorting). NULLs follow PG's default (last when ascending).
 */
const orderBy = (sort: QuerySort | null, columns: QueryColumn[]): string => {
    if (!sort) { return "" }
    const c = columns[sort.column]
    if (!c || UNSORTABLE_KINDS.includes(c.kind)) { throw new QueryRunError("invalid_sort", 400) }
    return ` ORDER BY ${ColumnRef(sort.column)}${c.type_oid === OID.json ? "::text" : ""}${sort.desc ? " DESC" : ""}`
}

/**
 * (Describes readUserRows below.) Runs the wrapped SQL in one Execute, counts each row as it arrives, and returns up to limit rows and
 * maxBytes (approximated by JSON.stringify character counts).
 * SECURITY (SQL sandbox, resource limits):
 * - One Execute because PG re-arms statement_timeout on every Execute. Reading in several Executes (as pg-cursor does) lets user SQL
 *   that evaluates set_config('statement_timeout', '0', true) on its first row disable the timeout from the second Execute on.
 *   The row limit is enforced by the wrapped SQL's LIMIT (limit + 1).
 * - Size is counted row by row in the 'row' listener. Rows past the limit are dropped uncounted, and the rest is read through up to
 *   LIMIT (limit + 1). node-pg also keeps rows in the result when there is a query_timeout callback, so the result's rows are emptied
 *   on every 'row' (only one row is held). Stopping with CancelRequest is not used: if the statement already finished, it would cancel
 *   the next one (ROLLBACK and so on).
 * - queryMode: "extended" (extended protocol), so as in runWrapped, PG rejects SQL that becomes several statements after wrapping.
 *   ExpandSchema is not applied either (same as expandSchema: false).
 * - query_timeout (node-pg's read timeout) is set by client.query (ExtendQueryTimeout: statement_timeout plus a margin).
 */
/** Columns whose values have no fixed length (the text form can grow). Numbers, booleans, dates and binary (only the size is returned) are left out */
const UNBOUNDED_KINDS: QueryColumnKind[] = ["other", "json", "geometry"]
/** Cap on one value's text form, even if max_result_bytes is larger. Well below what node-pg can turn into a string (about 540M characters) */
const VALUE_BYTES_HARD_MAX = 256 * 1024 * 1024

/**
 * SECURITY (resource limits): drops oversized values on the PG side. node-pg (pg-protocol) turns DataRow values into strings inside the
 * socket's 'data' handler, so a value over about 540M characters (SELECT repeat('a', 540000000)) crashes the whole api with an
 * ERR_STRING_TOO_LONG uncaughtException. That happens before the try in readUserRows, so it has to be stopped before it arrives.
 * Wraps the wrapped SQL once more (it has a LIMIT, so it is not flattened). When the octet_length of the text form of a column without
 * a fixed length (UNBOUNDED_KINDS) exceeds the limit (max_result_bytes, since one such value alone exceeds the response limit), the
 * value becomes NULL and the trailing flag column becomes true. readUserRows (sizeFlag) sees the flag and stops with "size" (reusing
 * the existing result-limit path). octet_length is at least the UTF-16 length, so values that pass fit in the limit in characters.
 * RETURNING on the write path, EXPLAIN and huge tiles in tile-server cannot be wrapped this way (a known limitation).
 */
const valueSizeGuard = (columns: QueryColumn[], maxBytes: number): { head: string, tail: string } => {
    const limit = Math.min(Math.max(Math.floor(maxBytes), 0), VALUE_BYTES_HARD_MAX)
    const unbounded = columns.flatMap((c, i) => UNBOUNDED_KINDS.includes(c.kind) ? [i] : [])
    // The length is computed once per row (json -> text is an I/O conversion). OFFSET 0 in the LATERAL subquery stops it from being
    // pulled up: otherwise the planner replaces z.nN with the expression and computes it twice, in the CASE and in the flag.
    // CASE turns a domain column into its base type, but RowDescription sends the base type of a domain anyway
    // (column kinds and value shapes stay as before wrapping).
    const len = (i: number) => `z.${ident(`n${i}`)}`
    const guarded = columns.map((_c, i) => unbounded.includes(i)
        ? `CASE WHEN ${len(i)} > ${limit} THEN NULL ELSE s.${ident(alias(i))} END`
        : `s.${ident(alias(i))}`)
    const flag = unbounded.length ? unbounded.map(i => `COALESCE(${len(i)} > ${limit}, false)`).join(" OR ") : "false"
    const lengths = unbounded.length
        ? ` CROSS JOIN LATERAL (SELECT ${unbounded.map(i => `pg_catalog.octet_length(s.${ident(alias(i))}::text) AS ${ident(`n${i}`)}`).join(", ")} OFFSET 0) AS z`
        : ""
    return { head: `SELECT ${[...guarded, flag].join(", ")} FROM (`, tail: `) AS s${lengths}` }
}

/** Types received as strings (json, jsonb; readUserRows parses only the rows it keeps) */
const JSON_OIDS = [OID.json, OID.jsonb]
const rawText = (v: string) => v

const readUserRows = async (
    client: pgClient, stmt: UserStatement, head: string, tail: string, limit: number, maxBytes: number,
    /** raw: receive every value in PG's text form (write path; json is not parsed either).
     *  sizeFlag: the last column of each row is valueSizeGuard's flag (true means an oversized value, so stop with "size";
     *  the flag column is removed from the row) */
    { raw = false, sizeFlag = false }: { raw?: boolean, sizeFlag?: boolean } = {},
) => {
    const rows: unknown[][] = []
    let finished: pg.QueryResult | null = null
    let size = 0
    let truncatedBy: QueryRunResult["truncated_by"] = null
    let settle: (e: Error | null, res?: pg.QueryResult) => void = () => {}
    const done = new Promise<void>((resolve, reject) => {
        settle = (e, res) => {
            if (!e) {
                finished = res ?? null
                return resolve()
            }
            // Read timeout: no answer even after PG's statement_timeout. The statement is cancelled and the connection discarded
            // (a ROLLBACK would wait behind the stuck statement), and the status matches the 504 of a timeout.
            if (IsQueryReadTimeout(e)) {
                AbandonClient(client)
                return reject(new QueryRunError("statement_timeout", 504))
            }
            reject(ToQueryError(WrapQueryError(e), stmt, head.length))
        }
    })
    // Completion and errors arrive in the callback (with a callback, node-pg does not emit 'error'; query_timeout wraps the callback too).
    // json and jsonb are received as strings, sized by string length, and parsed only for rows that are kept
    // (no parsing of rows read through past the limit, and no parse -> stringify just to measure).
    const query = new pg.Query({
        text: `${head}${stmt.text}\n${tail}`, rowMode: "array", queryMode: "extended", callback: (e: Error | null, res?: pg.QueryResult) => settle(e, res),
        types: { getTypeParser: (oid: number, format?: string) => raw || JSON_OIDS.includes(oid) ? rawText : pg.types.getTypeParser(oid, format as "text") },
    } as pg.QueryConfig)
    let jsonColumns: number[] | null = null
    query.on("row", (row: unknown[], result?: pg.ResultBuilder) => {
        if (result) { result.rows.length = 0 }
        if (truncatedBy) { return }
        const oversized = sizeFlag && row.pop() === true
        if (rows.length === limit) {
            truncatedBy = "limit"
            return
        }
        if (oversized) {
            truncatedBy = "size"
            return
        }
        // SECURITY (availability): never throw inside this listener. It runs inside the socket's data callback, so a throw does not reach
        // the try around await and stops the whole api with an uncaughtException (JSON.stringify throws RangeError when a value's JSON
        // exceeds V8's string limit of about 540M characters; SELECT repeat(chr(1), 90000000) grows 6x as \u0001).
        // Values that cannot be stringified or parsed are treated as over the limit and stop the read.
        try {
            jsonColumns ??= raw ? [] : (result?.fields ?? []).flatMap((f, i) => JSON_OIDS.includes(f.dataTypeID) ? [i] : [])
            // Approximate character count of the response JSON (same as JSON.stringify(row).length + 1: [ ], the commas and the row separator;
            // a json column counts as its string itself)
            size += row.reduce<number>((n, v, i) => n + 1 + (jsonColumns!.includes(i) && typeof v === "string" ? v.length : (JSON.stringify(v) ?? "null").length), 2)
            if (size > maxBytes) {
                truncatedBy = "size"
                return
            }
            for (const i of jsonColumns) {
                if (typeof row[i] === "string") { row[i] = JSON.parse(row[i] as string) }
            }
            rows.push(row)
        } catch {
            truncatedBy = "size"
        }
    })
    client.query(query as unknown as pg.QueryConfig)
    await done
    const res = finished as pg.QueryResult | null
    return { rows, truncatedBy, fields: res?.fields ?? [], command: res?.command || null, rowCount: res?.rowCount ?? null }
}

/**
 * Runs the user's SQL and returns up to the row limit. client must already be in BEGIN (READ ONLY), with the guard and role switch applied.
 * For lazy load it skips offset rows and sorts outside when sort is given (nothing is materialized, so every fetch reruns the whole query).
 * LIMIT / OFFSET are written as integers validated on the server (so they cannot clash with $1 in the user's SQL).
 */
export const RunUserQuery = async (
    client: pgClient, stmt: UserStatement, limit: number, postgis: string | null,
    { offset = 0, sort = null }: { offset?: number, sort?: QuerySort | null } = {},
): Promise<QueryRunResult> => {
    const started = performance.now()
    const described = await DescribeUserQuery(client, stmt, postgis)
    const { columns } = described
    const maxBytes = _.toNumber((GetConfig<AppConfig>("app") || {}).query?.max_result_bytes) ?? QUERY_RESULT_MAX_BYTES_DEFAULT
    const select = columns.length ? columns.map((c, i) => `${selectExpr(i, c.kind, described.geo[i], postgis)} AS ${ident(alias(i))}`).join(", ") : ""
    const tail = `) AS q${AliasList(columns.length)}${orderBy(sort, columns)} LIMIT ${limit + 1}${offset ? ` OFFSET ${offset}` : ""}`
    const guard = valueSizeGuard(columns, maxBytes)
    const { rows, truncatedBy } = await readUserRows(client, stmt, `${guard.head}${WRAP_HEAD(select)}`, `${tail}${guard.tail}`, limit, maxBytes, { sizeFlag: true })
    return {
        columns,
        rows,
        truncated: truncatedBy !== null,
        truncated_by: truncatedBy,
        limit,
        offset,
        ordered: stmt.ordered,
        elapsed_ms: Math.round(performance.now() - started),
    }
}

/**
 * Runs a write statement (kind: "write"). Runs it unwrapped in one Execute (one statement over the extended protocol), and takes rows from
 * RETURNING, EXPLAIN and the like up to limit rows and max_result_bytes (values stay text; readUserRows' raw). client must already be in
 * BEGIN (not READ ONLY), with the guard and role switch applied. COMMIT is up to the caller (write in WithQueryTransaction).
 * SECURITY (SQL sandbox): never run it twice (the read path runs LIMIT 0 for columns and then again, which would write twice).
 * Column type names are looked up after the run, in the same transaction.
 */
export const RunUserWrite = async (client: pgClient, stmt: UserStatement, limit: number): Promise<QueryWriteResult> => {
    const started = performance.now()
    const maxBytes = _.toNumber((GetConfig<AppConfig>("app") || {}).query?.max_result_bytes) ?? QUERY_RESULT_MAX_BYTES_DEFAULT
    const { rows, truncatedBy, fields, command, rowCount } = await readUserRows(client, stmt, "", "", limit, maxBytes, { raw: true })
    const types = fields.length
        ? await Rows<ColumnType>(COLUMN_TYPES_SQL, [fields.map(f => f.dataTypeID), fields.map(f => f.dataTypeModifier), ""], client) ?? []
        : []
    return {
        kind: "write",
        command,
        row_count: rowCount,
        columns: fields.map((f, i): QueryColumn => ({ name: f.name, type: types[i]?.type ?? String(f.dataTypeID), type_oid: f.dataTypeID, kind: "other" })),
        rows: rows as (string | null)[][],
        truncated: truncatedBy !== null,
        truncated_by: truncatedBy,
        limit,
        effect: stmt.effect,
        rescanned: null,
        elapsed_ms: Math.round(performance.now() - started),
    }
}
