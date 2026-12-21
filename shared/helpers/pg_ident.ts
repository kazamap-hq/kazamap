// Quoting of PG identifiers and literals. Shared by the API and the web UI (for example, inserting SQL completion candidates).
// Same rules as PG's quote_ident (quote_identifier in src/backend/utils/adt/ruleutils.c):
// - a name is left bare when it starts with a-z or _, the rest is only a-z, 0-9 and _
//   ($, upper case and non-ASCII letters all need quotes), and it is not a non-UNRESERVED keyword (the table below);
// - otherwise it is wrapped in "..." with each " doubled.
// The quote_all_identifiers GUC is not read (it is assumed to be off, the default).
//
// The keyword table is copied from PG's src/include/parser/kwlist.h: every keyword except UNRESERVED_KEYWORD
// (COL_NAME, TYPE_FUNC_NAME and RESERVED).
//   Source: PostgreSQL REL_18_STABLE (a85b5523e679870414bf94e44dee424d73753abb)
//   https://github.com/postgres/postgres/blob/a85b5523e679870414bf94e44dee424d73753abb/src/include/parser/kwlist.h
//   REL_17_STABLE and REL_19_STABLE (19 beta4) give the same set of words for this table.
// When a new PG major version comes out, follow the diff of kwlist.h.
// Quoting a word that an older PG does not reserve still names the same object, so the table may follow the newest version
// (quoting too much is harmless; quoting too little breaks).

/** Keywords in kwlist.h other than UNRESERVED_KEYWORD (PostgreSQL 18) */
const NON_UNRESERVED_KEYWORDS: ReadonlySet<string> = new Set([
    // COL_NAME_KEYWORD
    "between", "bigint", "bit", "boolean", "char", "character", "coalesce", "dec", "decimal", "exists", "extract", "float", "greatest",
    "grouping", "inout", "int", "integer", "interval", "json", "json_array", "json_arrayagg", "json_exists", "json_object",
    "json_objectagg", "json_query", "json_scalar", "json_serialize", "json_table", "json_value", "least", "merge_action", "national",
    "nchar", "none", "normalize", "nullif", "numeric", "out", "overlay", "position", "precision", "real", "row", "setof", "smallint",
    "substring", "time", "timestamp", "treat", "trim", "values", "varchar", "xmlattributes", "xmlconcat", "xmlelement", "xmlexists",
    "xmlforest", "xmlnamespaces", "xmlparse", "xmlpi", "xmlroot", "xmlserialize", "xmltable",
    // TYPE_FUNC_NAME_KEYWORD
    "authorization", "binary", "collation", "concurrently", "cross", "current_schema", "freeze", "full", "ilike", "inner", "is",
    "isnull", "join", "left", "like", "natural", "notnull", "outer", "overlaps", "right", "similar", "tablesample", "verbose",
    // RESERVED_KEYWORD
    "all", "analyse", "analyze", "and", "any", "array", "as", "asc", "asymmetric", "both", "case", "cast", "check", "collate", "column",
    "constraint", "create", "current_catalog", "current_date", "current_role", "current_time", "current_timestamp", "current_user",
    "default", "deferrable", "desc", "distinct", "do", "else", "end", "except", "false", "fetch", "for", "foreign", "from", "grant",
    "group", "having", "in", "initially", "intersect", "into", "lateral", "leading", "limit", "localtime", "localtimestamp", "not",
    "null", "offset", "on", "only", "or", "order", "placing", "primary", "references", "returning", "select", "session_user", "some",
    "symmetric", "system_user", "table", "then", "to", "trailing", "true", "union", "unique", "user", "using", "variadic", "when",
    "where", "window", "with",
])

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/

/** Whether the name can be written without quotes (PG's quote_ident leaves it bare) */
export const IsSafeIdent = (name: string) => SAFE_IDENT.test(name) && !NON_UNRESERVED_KEYWORDS.has(name)

/** Same result as PG's quote_ident */
export const QuoteIdent = (name: string) => IsSafeIdent(name) ? name : `"${name.replaceAll("\"", "\"\"")}"`

/** schema.name, each part passed through QuoteIdent */
export const QuoteQualified = (schema: string, name: string) => `${QuoteIdent(schema)}.${QuoteIdent(name)}`

/**
 * Same result as PG's quote_literal: ' becomes '', and a value containing \ becomes E'...' with \ doubled,
 * so it reads the same whatever standard_conforming_strings is.
 * SECURITY (SQL): use only where bind parameters cannot be passed (the SQL in a CartoCSS .mml of the style export).
 * When changing: keep both escapes; a literal that ends early lets the value inject SQL.
 */
export const QuoteLiteral = (value: string) => value.includes("\\")
    ? `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`
    : `'${value.replaceAll("'", "''")}'`
