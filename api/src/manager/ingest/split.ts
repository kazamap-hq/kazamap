import { DuckDBConnection } from "@duckdb/node-api"
import type { ImportSplitMeta, ImportTablePlan } from "kazamap-shared/types/import"
import { WorldMeshPgSql, type WorldMeshLevel } from "kazamap-shared/plugin/global/world_mesh"
import { ANTIMERIDIAN_MACROS_SQL, AntimeridianCutSql, AntimeridianNeedsCutSql } from "kazamap-shared/ingest/antimeridian"

// Splits by world grid square. Rebuilds the read result from read.ts (kz_out: columns c0..., geometry kz_geom in 4326) into rows
// with added columns for the grid code and the source row number. Everything runs inside DuckDB. Steps:
//
//   1. Dump geometries into single parts (point, line, polygon). Invalid polygons go through ST_MakeValid first, so that
//      ST_Intersection does not stop on a GEOS exception
//   2. Geometries outside lon +-180 / lat +-90 (antimeridian-crossing shapes drawn past 180) are shifted by 360 and clipped to the world.
//      Geometries inside the range that still jump 180 degrees or more across the antimeridian (e.g. the Aleutians reprojected to 4326)
//      are shifted in longitude and then cut at +-180 (ANTIMERIDIAN_NEEDS)
//   3. Split by vertex count first (shrinks the bounding box before clipping; copying a 260k-vertex shape once per grid square ran out of memory)
//   4. A point gets the grid square it falls in (kz_global_wm_code_at; points on an edge follow its rule). Lines and polygons are
//      ST_Intersection-ed with each grid square touching their bounding box (kz_global_wm_cells). Shapes whose bounding box fits in one grid square are not clipped
//   5. Dump again and drop empty, zero-area (polygons) and zero-length (lines) parts (those that only touched a grid square edge).
//      A line running exactly along a grid square edge would remain in the grid squares on both sides, so it is kept only in the grid
//      square containing the midpoint of its first segment (the same rule as points)
//   6. Split again only what still exceeds the vertex limit
//
// Each step is kept in a temp table (DuckDB spills large ones to temp_directory). Rows without geometry, and rows with nothing left
// after splitting, are kept as one row with NULL code and geometry, so no attributes are lost (same as importing without geometry).
// SECURITY (SQL): level and max_vertices are validated integers from the Plan, so they are embedded in the SQL (no user strings go in).
// When changing: keep them Math.trunc-ed numbers.

/** properties.split of the split result (tables_info) */
export const SplitMetaOf = (plan: ImportTablePlan): ImportSplitMeta | null => plan.split
    ? { grid: "global.world_mesh", level: plan.split.level, max_vertices: plan.split.max_vertices, code_column: plan.split.code_column, part_column: plan.split.part_column }
    : null

/**
 * For code_join and geocode (geometries built inside PG): DuckDB only adds the source row number column (c{columns}). PG does the split (SplitInPgSql)
 */
export const NumberRows = async (conn: DuckDBConnection, table: string, columns: number) => {
    await conn.run(`CREATE OR REPLACE TEMP TABLE kz_split_src AS SELECT *, CAST(rowid + 1 AS VARCHAR) AS c${columns} FROM ${table}`)
    await conn.run(`CREATE OR REPLACE TABLE ${table} AS SELECT * FROM kz_split_src`)
    await conn.run("DROP TABLE kz_split_src")
}

/** Inside the world range */
const INSIDE = "ST_XMin(g) >= -180 AND ST_XMax(g) <= 180 AND ST_YMin(g) >= -90 AND ST_YMax(g) <= 90"

// ------------------------------------------------------------------ Cut at the antimeridian (macros in shared/ingest/antimeridian.ts, shared with the web UI import map)

/**
 * Cuts geometries that jump 180 degrees or more across the antimeridian at +-180 (imports not split by world grid square;
 * with splitting, this is step 2 of SplitByWorldMesh). Rewrites table's geom (lon / lat) and returns the number of cut rows.
 * The geometry type becomes Multi or a collection (read.ts counts the types afterwards)
 */
export const CutAtAntimeridian = async (conn: DuckDBConnection, table: string, geom: string): Promise<number> => {
    for (const sql of ANTIMERIDIAN_MACROS_SQL) { await conn.run(sql) }
    const r = await conn.run(`UPDATE ${table} SET ${geom} = ${AntimeridianCutSql(geom)} WHERE ${AntimeridianNeedsCutSql(geom)}`)
    return Number(r.rowsChanged)
}

/**
 * Rebuilds table (columns c0..c{columns-1} and geom) into split rows. Adds c{columns} (grid code) and c{columns+1} (source row number, from 1).
 * Returns the source row count (rows) and the number of source rows cut at the antimeridian (antimeridianCut)
 */
export const SplitByWorldMesh = async (
    conn: DuckDBConnection, table: string, geom: string, columns: number, split: NonNullable<ImportTablePlan["split"]>,
): Promise<{ rows: number, antimeridianCut: number }> => {
    for (const sql of ANTIMERIDIAN_MACROS_SQL) { await conn.run(sql) }
    const lv = Math.trunc(split.level)
    const maxv = Math.trunc(split.max_vertices)
    const steps = [
        // Number the source rows in read order (kz_out keeps the insertion order of CREATE TABLE AS)
        `CREATE OR REPLACE TEMP TABLE kz_split_src AS SELECT rowid + 1 AS kz_no, * FROM ${table}`,
        // 1. Dump into single parts. Only invalid polygons get ST_MakeValid (parts collapsed into lines / points are dropped) and are dumped again.
        //    Dumping first keeps the points / lines of a GeometryCollection that mixes polygons with points / lines
        `CREATE OR REPLACE TEMP TABLE kz_split_1 AS
            SELECT kz_no, g, ST_Dimension(g) AS d FROM (
                SELECT kz_no, unnest(ST_Dump(CASE WHEN ST_Dimension(p) = 2 AND NOT ST_IsValid(p)
                    THEN ST_CollectionExtract(ST_MakeValid(p), 3) ELSE p END)).geom AS g
                FROM (SELECT kz_no, unnest(ST_Dump(${geom})).geom AS p FROM kz_split_src WHERE ${geom} IS NOT NULL))
            WHERE NOT ST_IsEmpty(g)`,
        // 2. Outside the world range: shift by -360, 0 and +360 and clip to the range. Shapes inside that jump 180 degrees or more are cut at +-180 (kz_am; kz_cut flags them for counting)
        `CREATE OR REPLACE TEMP TABLE kz_split_2 AS
            SELECT kz_no, g, d, false AS kz_cut FROM kz_split_1 WHERE ${INSIDE} AND NOT kz_am_needs(g)
            UNION ALL
            SELECT kz_no, unnest(COALESCE(c, [g])) AS g, d, c IS NOT NULL AS kz_cut FROM (SELECT kz_no, g, d, kz_am_cut(g) AS c FROM kz_split_1 WHERE kz_am_needs(g))
            UNION ALL
            SELECT kz_no, g, d, false AS kz_cut FROM (
                SELECT kz_no, d, unnest(ST_Dump(ST_CollectionExtract(ST_Intersection(ST_Affine(g, 1, 0, 0, 1, s.k, 0), ST_MakeEnvelope(-180, -90, 180, 90)), d + 1))).geom AS g
                FROM kz_split_1, (VALUES (-360.0), (0.0), (360.0)) s(k) WHERE NOT (${INSIDE}))
            WHERE NOT ST_IsEmpty(g)`,
        // Number of source rows cut at the antimeridian (shapes left as they were are not counted)
        `CREATE OR REPLACE TEMP TABLE kz_split_cut AS SELECT count(DISTINCT kz_no) AS n FROM kz_split_2 WHERE kz_cut`,
        // 3. Split by vertex count first
        `CREATE OR REPLACE TEMP TABLE kz_split_3 AS
            SELECT kz_no, g, d FROM kz_split_2 WHERE d = 0 OR ST_NPoints(g) <= ${maxv}
            UNION ALL
            SELECT kz_no, unnest(ST_Dump(ST_Subdivide(g, ${maxv}))).geom AS g, d FROM kz_split_2 WHERE d > 0 AND ST_NPoints(g) > ${maxv}`,
        // 4 and 5. A point gets its grid square. Lines / polygons are clipped per grid square they touch, dumped, and empty / zero-area / zero-length parts dropped
        `CREATE OR REPLACE TEMP TABLE kz_split_4 AS
            SELECT kz_no, kz_global_wm_code_at(ST_X(g), ST_Y(g), ${lv}) AS code, g, d FROM kz_split_3 WHERE d = 0
            UNION ALL
            SELECT kz_no, code, g, d FROM (
                SELECT kz_no, code, d, e, unnest(ST_Dump(CASE
                    WHEN ST_XMin(g) >= ST_XMin(e) AND ST_XMax(g) <= ST_XMax(e) AND ST_YMin(g) >= ST_YMin(e) AND ST_YMax(g) <= ST_YMax(e) THEN g
                    ELSE ST_CollectionExtract(ST_Intersection(g, e), d + 1) END)).geom AS g
                FROM (
                    SELECT p.kz_no, p.d, p.g, c.code, kz_global_wm_polygon(c.code) AS e
                    FROM kz_split_3 p, kz_global_wm_cells(ST_XMin(p.g), ST_YMin(p.g), ST_XMax(p.g), ST_YMax(p.g), ${lv}) c
                    WHERE p.d > 0))
            WHERE NOT ST_IsEmpty(g) AND CASE d WHEN 2 THEN ST_Area(g) > 0 ELSE ST_Length(g) > 0 END
                AND NOT (d = 1 AND ST_CoveredBy(g, ST_Boundary(e)) AND kz_global_wm_code_at(
                    (ST_X(ST_PointN(g, 1)) + ST_X(ST_PointN(g, 2))) / 2, (ST_Y(ST_PointN(g, 1)) + ST_Y(ST_PointN(g, 2))) / 2, ${lv}) IS DISTINCT FROM code)`,
        // 6. Split again only what still exceeds the limit
        `CREATE OR REPLACE TEMP TABLE kz_split_5 AS
            SELECT kz_no, code, g FROM kz_split_4 WHERE d = 0 OR ST_NPoints(g) <= ${maxv}
            UNION ALL
            SELECT kz_no, code, unnest(ST_Dump(ST_Subdivide(g, ${maxv}))).geom AS g FROM kz_split_4 WHERE d > 0 AND ST_NPoints(g) > ${maxv}`,
        // Copy the source columns. Rows with nothing left after splitting are kept as one row (NULL code and geometry)
        `CREATE OR REPLACE TABLE ${table} AS
            SELECT s.* EXCLUDE (kz_no, ${geom}), p.code AS c${columns}, CAST(s.kz_no AS VARCHAR) AS c${columns + 1}, p.g AS ${geom}
            FROM kz_split_src s LEFT JOIN kz_split_5 p ON p.kz_no = s.kz_no
            ORDER BY s.kz_no, p.code`,
    ]
    for (const sql of steps) { await conn.run(sql) }
    const n = (await conn.runAndReadAll("SELECT (SELECT count(*) FROM kz_split_src) AS n, (SELECT n FROM kz_split_cut) AS cut")).getRowObjectsJS()[0] as { n: bigint, cut: bigint }
    for (const t of ["kz_split_src", "kz_split_1", "kz_split_2", "kz_split_cut", "kz_split_3", "kz_split_4", "kz_split_5"]) { await conn.run(`DROP TABLE IF EXISTS ${t}`) }
    return { rows: Number(n.n), antimeridianCut: Number(n.cut) }
}

// Steps 0 and 1 in PG (to 4326, dump into single parts) and the antimeridian cut expressions. Shared by SplitInPgSql and AntimeridianCutRowsPgSql
const pgParts = (o: { source: string, key: string, geom: string, srid: number, postgis: string }, wideOnly = false) => {
    const f = (name: string) => `"${o.postgis.replace(/"/g, '""')}".${name}`
    const srid = Math.trunc(o.srid)
    const shifted = (g: string) => `${f("st_shiftlongitude")}(${g})`
    return {
        f,
        // wideOnly: dump only rows wider than 180 degrees (when only counting cut rows; other rows have nothing to cut)
        parts: `s0 AS (
    SELECT * FROM (SELECT ${o.key} AS k, ${srid === 4326 ? o.geom : `${f("st_transform")}(${o.geom}, 4326)`} AS g FROM ${o.source} WHERE ${o.geom} IS NOT NULL) AS s0
    ${wideOnly ? `WHERE ${f("st_xmax")}(s0.g) - ${f("st_xmin")}(s0.g) > 180` : ""}
), s1 AS (
    SELECT s0.k, d.geom AS g, ${f("st_dimension")}(d.geom) AS dm
    FROM s0 CROSS JOIN LATERAL ${f("st_dump")}(s0.g) AS p
    CROSS JOIN LATERAL ${f("st_dump")}(CASE WHEN ${f("st_dimension")}(p.geom) = 2 AND NOT ${f("st_isvalid")}(p.geom)
        THEN ${f("st_collectionextract")}(${f("st_makevalid")}(p.geom), 3) ELSE p.geom END) AS d
    WHERE NOT ${f("st_isempty")}(d.geom)
)`,
        /** Whether the single-part geometry g is cut at the antimeridian (same condition as kz_am_needs in DuckDB) */
        needs: (g: string) => `${f("st_dimension")}(${g}) > 0
        AND ${f("st_xmin")}(${g}) >= -180 AND ${f("st_xmax")}(${g}) <= 180 AND ${f("st_ymin")}(${g}) > -90 AND ${f("st_ymax")}(${g}) < 90
        AND ${f("st_xmax")}(${g}) - ${f("st_xmin")}(${g}) > 180 AND ${f("st_xmax")}(${shifted(g)}) - ${f("st_xmin")}(${shifted(g)}) < 180`,
        /** The cut geometry (original dimension only). NULL when invalid or empty (the caller keeps the original geometry) */
        cut: (g: string, dm: string) => `(SELECT CASE WHEN ${f("st_isvalid")}(x.c) AND NOT ${f("st_isempty")}(x.c) THEN x.c END
        FROM (SELECT ${f("st_collectionextract")}(${f("st_wrapx")}(${shifted(g)}, 180, -360), ${dm} + 1) AS c) AS x)`,
    }
}

/**
 * Number of source rows cut at the antimeridian when splitting inside PG (antimeridian_cut of the import summary). A SELECT counting from the same source as SplitInPgSql; the column is n (text)
 */
export const AntimeridianCutRowsPgSql = (o: { source: string, key: string, geom: string, srid: number, postgis: string }): string => {
    const { parts, needs, cut } = pgParts(o, true)
    return `WITH ${parts}
SELECT pg_catalog.count(DISTINCT k)::text AS n FROM s1 WHERE ${needs("g")} AND ${cut("g", "dm")} IS NOT NULL`
}

/**
 * Splits inside PG. code_join and geocode geometries are built inside PG by joining reference data, so they are split there too.
 * Same steps as SplitByWorldMesh. Code expressions come from WorldMeshPgSql in shared (the same expressions as the DuckDB macros).
 * No functions are added to PG (the system runs on RDS and does not modify the user's database).
 * Returns a SELECT turning source rows (key column = source row number, geom column in srid) into split rows (k, code, g in 4326).
 * SECURITY (identifiers): source / key / geom must already be quoted by the caller; postgis is the PostGIS schema as an unquoted name
 * (quoted here). srid, level and max_vertices are embedded as truncated numbers. When changing: do not embed any other value.
 */
export const SplitInPgSql = (o: {
    source: string, key: string, geom: string, srid: number, postgis: string, split: NonNullable<ImportTablePlan["split"]>,
}): string => {
    const { f, parts, needs, cut } = pgParts(o)
    const wm = WorldMeshPgSql(Math.trunc(o.split.level) as WorldMeshLevel)
    const maxv = Math.trunc(o.split.max_vertices)
    const inside = (g: string) => `${f("st_xmin")}(${g}) >= -180 AND ${f("st_xmax")}(${g}) <= 180 AND ${f("st_ymin")}(${g}) >= -90 AND ${f("st_ymax")}(${g}) <= 90`
    const r = wm.cellRange(`${f("st_xmin")}(s3.g)`, `${f("st_ymin")}(s3.g)`, `${f("st_xmax")}(s3.g)`, `${f("st_ymax")}(s3.g)`)
    const [x0, y0, x1, y1] = wm.cellBounds("kz_i.i", "kz_j.j")
    const mid = (axis: "x" | "y") => `(${f(`st_${axis}`)}(${f("st_pointn")}(x.g1, 1)) + ${f(`st_${axis}`)}(${f("st_pointn")}(x.g1, 2))) / 2`
    return `
WITH ${parts}, s2 AS (
    SELECT k, g, dm FROM s1 WHERE ${inside("g")} AND NOT (${needs("g")})
    UNION ALL
    SELECT s1.k, d.geom, s1.dm
    FROM s1 CROSS JOIN LATERAL (SELECT ${cut("s1.g", "s1.dm")} AS c) AS w
    CROSS JOIN LATERAL ${f("st_dump")}(COALESCE(w.c, s1.g)) AS d
    WHERE ${needs("s1.g")} AND NOT ${f("st_isempty")}(d.geom)
    UNION ALL
    SELECT s1.k, d.geom, s1.dm
    FROM s1 CROSS JOIN (VALUES (-360.0::float8), (0.0::float8), (360.0::float8)) AS t(x)
    CROSS JOIN LATERAL ${f("st_dump")}(${f("st_collectionextract")}(${f("st_intersection")}(${f("st_translate")}(s1.g, t.x, 0), ${f("st_makeenvelope")}(-180, -90, 180, 90, 4326)), s1.dm + 1)) AS d
    WHERE NOT (${inside("s1.g")}) AND NOT ${f("st_isempty")}(d.geom)
), s3 AS (
    SELECT k, g, dm FROM s2 WHERE dm = 0 OR ${f("st_npoints")}(g) <= ${maxv}
    UNION ALL
    SELECT k, ${f("st_subdivide")}(g, ${maxv}), dm FROM s2 WHERE dm > 0 AND ${f("st_npoints")}(g) > ${maxv}
), s4 AS (
    SELECT k, ${wm.pointCode(`${f("st_x")}(g)`, `${f("st_y")}(g)`)} AS code, g, dm FROM s3 WHERE dm = 0
    UNION ALL
    SELECT x.k, x.code, x.g1, x.dm FROM (
        SELECT c.k, c.code, c.dm, c.e, d.geom AS g1 FROM (
            SELECT s3.k, s3.dm, s3.g, ${wm.cellCode("kz_i.i", "kz_j.j")} AS code, ${f("st_makeenvelope")}(${x0}, ${y0}, ${x1}, ${y1}, 4326) AS e
            FROM s3
            CROSS JOIN LATERAL pg_catalog.generate_series(${r.j0}, ${r.j1}) AS kz_j(j)
            CROSS JOIN LATERAL pg_catalog.generate_series(${r.i0}, ${r.i1}) AS kz_i(i)
            WHERE s3.dm > 0
        ) AS c
        CROSS JOIN LATERAL ${f("st_dump")}(CASE
            WHEN ${f("st_xmin")}(c.g) >= ${f("st_xmin")}(c.e) AND ${f("st_xmax")}(c.g) <= ${f("st_xmax")}(c.e) AND ${f("st_ymin")}(c.g) >= ${f("st_ymin")}(c.e) AND ${f("st_ymax")}(c.g) <= ${f("st_ymax")}(c.e) THEN c.g
            ELSE ${f("st_collectionextract")}(${f("st_intersection")}(c.g, c.e), c.dm + 1) END) AS d
    ) AS x
    WHERE NOT ${f("st_isempty")}(x.g1) AND CASE x.dm WHEN 2 THEN ${f("st_area")}(x.g1) > 0 ELSE ${f("st_length")}(x.g1) > 0 END
        AND NOT (x.dm = 1 AND ${f("st_coveredby")}(x.g1, ${f("st_boundary")}(x.e)) AND ${wm.pointCode(mid("x"), mid("y"))} IS DISTINCT FROM x.code)
)
SELECT k, code, g FROM s4 WHERE dm = 0 OR ${f("st_npoints")}(g) <= ${maxv}
UNION ALL
SELECT k, code, ${f("st_subdivide")}(g, ${maxv}) FROM s4 WHERE dm > 0 AND ${f("st_npoints")}(g) > ${maxv}`
}
