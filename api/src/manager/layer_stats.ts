import _ from "ansuko"
import pg from "pg"
import { ckmeans } from "simple-statistics"
import { Query, pgClient } from "kazamap-shared/helpers/db"
import { type LonLatBoxes, NarrowerBoxes } from "kazamap-shared/helpers/lonlat_box"
import {
    LAYER_NO_CATEGORY_COLUMN_KINDS, LAYER_NUMERIC_COLUMN_KINDS, LAYER_STATS_JENKS_MAX_VALUES, LayerColumn, LayerColumnKind, LayerStatsMethod, LayerStatsResult,
} from "kazamap-shared/types/layers"
import { TableType } from "kazamap-shared/types/tables"
import { TableLayerError, TableSample } from "./table_layer"
import { RowsMeta } from "./table_rows"

// Layer classification statistics and column lists. Aggregates over the layer's own SQL (for table layers, including filters)
// used as a subquery.
//
// SECURITY (identifiers, privileges, user SQL):
// - The layer SQL is rebuilt by service/layers.ts from the saved source (tables: BuildTableLayerSql, queries: buildQueryLayerSql),
//   the same building as what is sent to the tile server. No SQL or identifiers are taken from the client.
// - The client names a column, but it is never embedded as given: only a name that exactly matches a column of the layer SQL run
//   with LIMIT 0 (DescribeLayerColumns) is used, quoted with pg.escapeIdentifier. Geometry and key columns are excluded.
// - Values (quantile positions, row limits) are bind parameters. Functions are qualified with pg_catalog, because query layers
//   run with the user's default search_path.
// - Callers run this on a client that has already done BEGIN -> READ ONLY -> GuardTransaction("stats", statement_timeout 5 s)
//   -> switch to the effective role (tables: WithUserTable, queries: WithQueryTransaction). For query layers in simple mode,
//   pg_role is not a boundary.
// - Jenks is computed in the API without an extension (must run on RDS). At most LAYER_STATS_JENKS_MAX_VALUES values are read.
// When changing: never embed a column name or SQL from the request; keep every function qualified.

/** Type oids that ST_AsMVT writes as numbers or booleans. Others become their text output; jsonb is expanded per key. */
const OID = { bool: 16, int8: 20, int2: 21, int4: 23, float4: 700, float8: 701, numeric: 1700, jsonb: 3802 }

const kindOf = (oid: number): LayerColumnKind =>
    [OID.int2, OID.int4, OID.int8].includes(oid) ? "integer"
        : [OID.float4, OID.float8].includes(oid) ? "float"
            : oid === OID.numeric ? "decimal"
                : oid === OID.bool ? "boolean"
                    : oid === OID.jsonb ? "other"
                        : "string"

/** Layer SQL (same shape as sent to the tile server). values are its $n, geom is the geometry column name. */
export interface LayerDataSql {
    sql: string
    values: unknown[]
    geom: string
    /** Names left out of the column list (the key property). */
    exclude: string[]
    /** Rows were sampled with TABLESAMPLE. */
    sampled: boolean
    /** Schema of the PostGIS extension (null if not installed). */
    postgis: string | null
}

// SECURITY (function hijacking): multi-argument unnest is not qualified. The parser rewrites it into one pg_catalog.unnest per
// argument (qualifying it fails, as there is no 2-argument function). Verified that an unnest(oid[]) placed on search_path is not chosen.
const TYPE_NAMES_SQL = `
SELECT pg_catalog.format_type(u.o, NULLIF(u.m, -1)) AS type
FROM unnest($1::pg_catalog.oid[], $2::int[]) WITH ORDINALITY AS u(o, m, i)
ORDER BY u.i
`

/**
 * Runs the layer SQL with LIMIT 0 to get the columns that appear in tile properties (excluding the geometry and key columns).
 * SECURITY (SQL): statements containing user SQL are sent with the extended protocol (queryMode: "extended"). With empty values
 * node-pg uses the simple protocol, which would accept a wrapped string that turns into multiple statements.
 * When changing: keep queryMode: "extended" on every statement that wraps data.sql.
 */
export const DescribeLayerColumns = async (client: pgClient, data: LayerDataSql): Promise<LayerColumn[]> => {
    const res = await Query({ text: `SELECT * FROM (${data.sql}) s LIMIT 0`, values: data.values, expandSchema: false, queryMode: "extended" }, client, true) as pg.QueryResult
    const fields = res.fields ?? []
    const types = fields.length
        ? (await Query({ text: TYPE_NAMES_SQL, values: [fields.map(f => f.dataTypeID), fields.map(f => f.dataTypeModifier)], expandSchema: false }, client) as { type: string }[] | null) ?? []
        : []
    return fields
        .map((f, i): LayerColumn => ({ name: f.name, type: types[i]?.type ?? String(f.dataTypeID), kind: kindOf(f.dataTypeID) }))
        .filter(c => c.name !== data.geom && !data.exclude.includes(c.name))
}

/**
 * Extent of a query layer (GET /layers/:uid/extent): ST_Extent of the geometry in EPSG:4326 (rows with SRID 0 are skipped).
 * Uses the narrower longitude arc: the ST_ShiftLongitude box is taken in the same scan and the narrower one is used
 * (measuring again after seeing the width would run the user's SQL twice).
 * Returns null on timeout or SQL failure (the map just does not zoom to it). Run as the last statement of a transaction that rolls back.
 */
export const LayerDataExtent = async (client: pgClient, data: LayerDataSql): Promise<LonLatBoxes | null> => {
    if (!data.postgis) { return null }
    const fn = (name: string) => `${pg.escapeIdentifier(data.postgis!)}.${name}`
    const g = `s.${pg.escapeIdentifier(data.geom)}`
    // SECURITY (function hijacking): PostGIS only has box3d versions of st_xmin etc., so the box2d from st_extent is cast to box3d
    // explicitly. Relying on the implicit cast would let anyone who can CREATE in the PostGIS schema hijack it with st_xmin(box2d).
    const box = (col: string) => {
        const b = `(x.${col})::${fn("box3d")}`
        return `pg_catalog.json_build_array(${fn("st_xmin")}(${b}), ${fn("st_ymin")}(${b}), ${fn("st_xmax")}(${b}), ${fn("st_ymax")}(${b}))`
    }
    const sql = `
SELECT ${box("b")} AS extent, ${box("sb")} AS shifted
FROM (
    SELECT ${fn("st_extent")}(t.g) AS b, ${fn("st_extent")}(${fn("st_shiftlongitude")}(t.g)) AS sb
    FROM (SELECT ${fn("st_transform")}(${g}, 4326) AS g FROM (${data.sql}) s WHERE ${g} IS NOT NULL AND ${fn("st_srid")}(${g}) <> 0) t
) x
WHERE x.b IS NOT NULL`
    try {
        const rows = await Query({ text: sql, values: data.values, expandSchema: false, queryMode: "extended" }, client) as { extent: number[], shifted: number[] | null }[] | null
        return NarrowerBoxes(rows?.[0]?.extent, rows?.[0]?.shifted)
    } catch (e) {
        console.warn("[LAYER_STATS]", "extent failed", (e as { code?: string })?.code ?? e)
        return null
    }
}

/** Table types that support TABLESAMPLE. Views and foreign tables do not; they are aggregated in full within the 5 s timeout. */
const SAMPLEABLE_TYPES: TableType[] = ["table", "partitioned", "mview"]
/** Tables with more estimated rows are sampled, at a rate that keeps about this many rows. */
const STATS_SAMPLE_ROWS = 100_000
/** BERNOULLI (per row, reads every page) up to this many rows, SYSTEM (per page, skips pages) above. Same approach as the preview. */
const STATS_BERNOULLI_MAX_ROWS = 1_000_000

/** Whether to sample a table layer's statistics, from the estimated row count. Not sampled before ANALYZE or for views. */
export const StatsSampleOf = (meta: RowsMeta): TableSample | null => {
    const rows = Number(meta.reltuples)
    if (!SAMPLEABLE_TYPES.includes(meta.table_type) || !(rows > STATS_SAMPLE_ROWS)) { return null }
    return {
        method: rows <= STATS_BERNOULLI_MAX_ROWS ? "BERNOULLI" : "SYSTEM",
        percent: Math.min(100, STATS_SAMPLE_ROWS / rows * 100),
    }
}

/** Cleans up class breaks: ascending, unique, > min and <= max. A step break means "this value and above is the next class". */
const tidyBreaks = (breaks: number[], min: number, max: number) =>
    _.uniq(breaks.filter(b => Number.isFinite(b) && b > min && b <= max).sort((a, b) => a - b))

/**
 * Jenks natural breaks: the 1-D split minimizing the within-class sum of squared deviations. This is the same problem as optimal
 * 1-D k-means, so simple-statistics' ckmeans solves it. The breaks are the first values of the second and later classes.
 */
const jenksBreaks = (values: number[], classes: number) => {
    const k = Math.min(classes, _.uniq(values).length)
    if (k < 2) { return [] }
    return ckmeans(values, k).slice(1).map(c => c[0])
}

/**
 * Computes classification statistics. column must be one returned by DescribeLayerColumns (the caller matched the name).
 * Numeric methods (quantile / equal / jenks) only accept numeric columns (others: 400 invalid_column).
 */
export const FetchLayerStats = async (
    client: pgClient, data: LayerDataSql, column: LayerColumn, method: LayerStatsMethod, classes: number,
): Promise<LayerStatsResult> => {
    const v = `s.${pg.escapeIdentifier(column.name)}`
    const g = `s.${pg.escapeIdentifier(data.geom)}`
    const from = `FROM (${data.sql}) s WHERE ${g} IS NOT NULL AND ${v} IS NOT NULL`
    const n = data.values.length
    const p = (k: number) => `$${n + k}`

    if (method === "unique") {
        if (LAYER_NO_CATEGORY_COLUMN_KINDS.includes(column.kind)) { throw new TableLayerError("invalid_column", 400) }
        // Integer columns stay numbers (numeric labels in match); others use their text form, as in the tiles.
        const label = column.kind === "integer" ? `(${v})::int8` : `(${v})::text`
        const sql = `
WITH d AS MATERIALIZED (SELECT ${label} AS v ${from}),
c AS (SELECT d.v, pg_catalog.count(*)::int AS n FROM d GROUP BY d.v)
SELECT (SELECT pg_catalog.count(*) FROM d)::int AS count,
       COALESCE((
           SELECT pg_catalog.json_agg(pg_catalog.json_build_object('value', x.v, 'count', x.n) ORDER BY x.n DESC, x.v)
           FROM (SELECT c.v, c.n FROM c ORDER BY c.n DESC, c.v LIMIT ${p(1)}::int) x
       ), '[]'::json) AS values`
        const rows = await Query({ text: sql, values: [...data.values, classes], expandSchema: false }, client) as { count: number, values: { value: string | number, count: number }[] }[] | null
        const row = rows?.[0]
        const values = row?.values ?? []
        const count = row?.count ?? 0
        return {
            column: column.name, method, count, min: null, max: null,
            values, other_count: count - _.sum(values.map(x => x.count)), sampled: data.sampled,
        }
    }

    if (!LAYER_NUMERIC_COLUMN_KINDS.includes(column.kind)) { throw new TableLayerError("invalid_column", 400) }
    // NaN and +-Infinity cannot be classified, so they are dropped. Jenks values are a shuffled cut of the whole set
    // (the read order number is shuffled with hashint8, as in the preview).
    const quantiles = method === "quantile" ? _.range(1, classes).map(k => k / classes) : null
    const sql = `
WITH d AS MATERIALIZED (
    SELECT x.v, pg_catalog.row_number() OVER () AS rn
    FROM (SELECT (${v})::float8 AS v ${from}) x
    WHERE x.v <> 'NaN'::float8 AND x.v <> 'Infinity'::float8 AND x.v <> '-Infinity'::float8
)
SELECT pg_catalog.count(*)::int AS count, pg_catalog.min(d.v) AS min, pg_catalog.max(d.v) AS max,
       ${quantiles ? `pg_catalog.percentile_cont(${p(1)}::float8[]) WITHIN GROUP (ORDER BY d.v)` : "NULL::float8[]"} AS breaks,
       ${method === "jenks" ? `(SELECT pg_catalog.array_agg(y.v) FROM (SELECT d2.v FROM d d2 ORDER BY pg_catalog.hashint8(d2.rn) LIMIT ${p(1)}::int) y)` : "NULL::float8[]"} AS sample
FROM d`
    const extra = quantiles ? [quantiles] : method === "jenks" ? [LAYER_STATS_JENKS_MAX_VALUES] : []
    const rows = await Query({ text: sql, values: [...data.values, ...extra], expandSchema: false }, client) as
        { count: number, min: number | null, max: number | null, breaks: number[] | null, sample: number[] | null }[] | null
    const row = rows?.[0]
    const count = row?.count ?? 0
    const min = row?.min ?? null
    const max = row?.max ?? null
    let breaks: number[] = []
    if (min !== null && max !== null && max > min) {
        if (method === "quantile") {
            breaks = row?.breaks ?? []
        } else if (method === "equal") {
            breaks = _.range(1, classes).map(k => min + (max - min) * k / classes)
        } else {
            breaks = jenksBreaks((row?.sample ?? []).map(Number), classes)
        }
    }
    return {
        column: column.name, method, count, min, max,
        breaks: min !== null && max !== null ? tidyBreaks(breaks.map(Number), min, max) : [],
        sampled: data.sampled || (method === "jenks" && count > LAYER_STATS_JENKS_MAX_VALUES),
    }
}
