// Types of GET /queries/catalog (the source of completion candidates in the SQL editor)

import type { TableType } from "./tables"

/** A table offered as a completion candidate (visible with the effective role; from tables_info) */
export interface QueryCatalogTable {
    schema: string
    name: string
    table_type: TableType
    /** A table hidden in the list (still offered as a candidate, but ranked lower) */
    is_hidden: boolean
    /** Only columns readable with the effective role (in attnum order) */
    columns: QueryCatalogColumn[]
}

export interface QueryCatalogColumn {
    name: string
    /** format_type string (such as geometry(Point,4326)) */
    type: string
    comment: string | null
}

/**
 * A PostGIS function (only those with a manual page). Overloads with the same schema and name are merged into one.
 * name has the proper letter case (ST_Buffer). PG folds it to lower case, so insert it without quotes.
 */
export interface QueryCatalogFunction {
    schema: string
    name: string
    /** Manual page names (without .html). The URL comes from PostgisManualUrl (shared/helpers/postgis_manual.ts). */
    pages: string[]
    signatures: QueryCatalogSignature[]
}

export interface QueryCatalogSignature {
    /** pg_get_function_arguments (argument names, types and DEFAULT) */
    args: string
    /** pg_get_function_result */
    result: string
    /** STRICT (returns NULL when given NULL) */
    strict: boolean
}

/** GET /queries/catalog */
export interface QueryCatalog {
    /** PostGIS version (major.minor; used in manual URLs). null if PostGIS is missing or unreadable. */
    postgis_version: string | null
    tables: QueryCatalogTable[]
    functions: QueryCatalogFunction[]
}
