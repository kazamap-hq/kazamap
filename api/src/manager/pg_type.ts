import { First, pgClient } from "kazamap-shared/helpers/db"

// Column type names (format_type) in a stable form, plus lookups of the PostGIS and pg_trgm extension schemas.
//
// format_type() qualifies types not visible on search_path with their schema. kazamap's connection search_path is only
// pg_catalog, pg_temp (shared/helpers/db.ts; prevents function substitution), so with PostGIS in public it returns
// "public.geometry(Point,4326)". To keep tables_info.columns types, the structure hash and "^geometry" checks (table_geometry,
// code_join, import column matching, whether the web UI can sort) unchanged, only types from public and from the PostGIS extension's
// schema are unqualified (so PostGIS outside public also gives an unqualified "geometry(...)"). Types of other schemas stay qualified.

/** SQL expression for the type name. typid / typmod are SQL expressions (for example "a.atttypid", "a.atttypmod"); never request values */
export const TypeNameSql = (typid: string, typmod: string) => `(
    SELECT CASE WHEN (tn.nspname = 'public' OR tn.oid = (SELECT e.extnamespace FROM pg_catalog.pg_extension e WHERE e.extname = 'postgis'))
                     AND pg_catalog.starts_with(f.t, pg_catalog.quote_ident(tn.nspname) || '.')
                THEN pg_catalog.substr(f.t, pg_catalog.length(pg_catalog.quote_ident(tn.nspname)) + 2)
                ELSE f.t END
    FROM pg_catalog.pg_type ty
    JOIN pg_catalog.pg_namespace tn ON tn.oid = ty.typnamespace
    CROSS JOIN LATERAL (SELECT pg_catalog.format_type(${typid}, ${typmod}) AS t) f
    WHERE ty.oid = ${typid})`

/** SQL for the schema the PostGIS extension is in (one row, column nspname; no rows if not installed). Also used as a subquery */
export const POSTGIS_SCHEMA_SQL = "SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'"

/**
 * Schema the PostGIS extension is in (null if not installed). PostGIS functions and types are qualified with it
 * (kazamap's connection search_path is only pg_catalog, pg_temp).
 */
export const PostgisSchema = async (client: pgClient): Promise<string | null> =>
    (await First<{ nspname: string }>(POSTGIS_SCHEMA_SQL, [], client))?.nspname ?? null

/**
 * Schema of pg_trgm, used for name similarity search. null when not installed, or when the database ctype is C / POSIX (Japanese text
 * does not split into trigrams); search then falls back to prefix and substring matches. kazamap does not install extensions itself
 * (setup and upgrades install them in the bundled database). Functions are called qualified with this schema.
 */
export const TrgmSchema = async (client: pgClient): Promise<string | null> => {
    const row = await First<{ nspname: string, ctype: string }>(
        `SELECT n.nspname, (SELECT d.datctype FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()) AS ctype FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'`, [], client)
    if (!row || ["C", "POSIX"].includes(row.ctype)) { return null }
    return row.nspname
}
