// Value code to name column (lookups of the Plan). The code column is kept and a name column is added.
// The server read.ts and the web UI sample use the same rules. Must not depend on Node APIs.
//
// The lookup key is the source value as a string. DuckDB decimal types (xlsx numeric cells, dBASE N type, ...) give "16001.0",
// so the trailing ".0" is removed (the key in the code table is "16001"). Surrounding whitespace is trimmed.

/** Decimal types (the trailing .0 of the key is removed). The set may change, so it is checked with includes */
const FLOAT_TYPES = ["FLOAT", "DOUBLE"]
const isFloat = (duckType: string) => FLOAT_TYPES.includes(duckType) || duckType.startsWith("DECIMAL")

/** Key expression (col is the column, already quoted as an identifier) */
export const LookupKeyExpr = (col: string, duckType: string) => isFloat(duckType)
    ? `regexp_replace(trim(CAST(${col} AS VARCHAR)), '\\.0+$', '')`
    : `trim(CAST(${col} AS VARCHAR))`

/** Key (JS version). value is the value as a string made by DuckDB */
export const LookupKey = (value: string, duckType: string) => isFloat(duckType) ? value.trim().replace(/\.0+$/, "") : value.trim()

/**
 * Column names of the temp code table. They must not collide with source column names (user data): with "code", the key expression
 * inside the correlated subquery would resolve "code" to the code table column and always match.
 */
export const LOOKUP_CODE_COLUMN = "kz_lookup_code"
export const LOOKUP_NAME_COLUMN = "kz_lookup_name"

/** Name expression (table is the temp code table with the two columns LOOKUP_CODE_COLUMN and LOOKUP_NAME_COLUMN) */
export const LookupExpr = (table: string, keyExpr: string) => `(SELECT ${LOOKUP_NAME_COLUMN} FROM ${table} WHERE ${LOOKUP_CODE_COLUMN} = ${keyExpr})`
