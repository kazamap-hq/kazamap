// Cuts geometries at the antimeridian in DuckDB. The API import (CutAtAntimeridian and the world grid square split in split.ts)
// and the web UI import map (preview.ts) cut with the same macros.
// The web UI's DuckDB (WASM 1.5.4) cannot pass lambda variables to a macro, so AntimeridianCutSql and AntimeridianNeedsCutSql are for the API only.
//
// What is cut: a single (non-point) geometry that lies within +-180, does not touch a pole (lat +-90), is wider than 180 degrees,
// and is narrower than 180 degrees after shifting longitudes (negative ones + 360).
// For a single geometry this equals "has an edge that jumps 180 degrees or more across the antimeridian", so the bounding box is
// enough and edges are not unpacked. Geometries touching a pole (Antarctica) and ones still 180 degrees or wider after the shift
// (a line around the world) are not cut.
// Same as PostGIS ST_WrapX(ST_ShiftLongitude(g), 180, -360): cut the shifted geometry at 180 and move the east part back by -360.
// If the result is invalid, the original geometry is kept.
// DuckDB has no ST_ShiftLongitude, so negative longitudes of each vertex get +360 and lines/rings are rebuilt (same arithmetic as PG).
// ST_MakeLine rejects points with Z or M, so only geometries with Z or M are shifted with PROJ lon_wrap (longitude 0 to 360, same WGS84).
// PROJ goes through radians, so coordinates carry an error of about 1e-14 degrees: a vertex exactly on a grid square boundary
// may leave a sliver of near-zero length on the other side.
// The shift back uses ST_Affine: ST_Translate in DuckDB spatial multiplies x by z for geometries with Z (same for the part outside +-180).

/** DuckDB temp macros (kz_am_needs: whether a single geometry is cut. kz_am_cut: the cut parts of a single geometry, NULL if it cannot be cut). Run after loading spatial. */
export const ANTIMERIDIAN_MACROS_SQL = [
    `CREATE OR REPLACE TEMP MACRO kz_am_shift_ring(r) AS ST_MakeLine(list_transform(ST_Dump(ST_Points(r)),
        d -> ST_Translate(d.geom, CASE WHEN ST_X(d.geom) < 0 THEN 360 ELSE 0 END, 0)))`,
    // Longitude to 0..360 (replaces ST_ShiftLongitude; single line or polygon)
    `CREATE OR REPLACE TEMP MACRO kz_am_shift(x) AS CASE
        WHEN ST_HasZ(x) OR ST_HasM(x) THEN ST_Transform(x, 'EPSG:4326', '+proj=longlat +datum=WGS84 +lon_wrap=180 +no_defs', always_xy := true)
        WHEN ST_Dimension(x) = 1 THEN kz_am_shift_ring(x)
        ELSE ST_MakePolygon(kz_am_shift_ring(ST_ExteriorRing(x)), list_transform(range(1, ST_NInteriorRings(x) + 1), i -> kz_am_shift_ring(ST_InteriorRingN(x, i)))) END`,
    // Width is measured on the shifted vertex longitudes (no geometry is built). DuckDB's AND does not short-circuit on cheap conditions
    // (it would unpack vertices of every geometry: 10x slower on 125k geometries), so only CASE is used to look at vertices after the bounding box test.
    `CREATE OR REPLACE TEMP MACRO kz_am_needs(x) AS CASE
        WHEN ST_Dimension(x) > 0 AND ST_XMin(x) >= -180 AND ST_XMax(x) <= 180 AND ST_YMin(x) > -90 AND ST_YMax(x) < 90 AND ST_XMax(x) - ST_XMin(x) > 180
        THEN list_transform([list_transform(ST_Dump(ST_Points(x)), d -> CASE WHEN ST_X(d.geom) < 0 THEN ST_X(d.geom) + 360 ELSE ST_X(d.geom) END)],
            l -> list_max(l) - list_min(l))[1] < 180
        ELSE false END`,
    // West of 180 of the shifted geometry (as is) and east of it (moved back by -360). Cutting a polygon leaves lines/points on the 180 line, so only the original dimension is kept.
    `CREATE OR REPLACE TEMP MACRO kz_am_pieces(x) AS list_transform([kz_am_shift(x)], s -> flatten(list_transform([
        ST_Intersection(s, ST_MakeEnvelope(-180, -90, 180, 90)),
        ST_Affine(ST_Intersection(s, ST_MakeEnvelope(180, -90, 540, 90)), 1, 0, 0, 1, -360, 0)],
        y -> list_filter(list_transform(ST_Dump(ST_CollectionExtract(y, ST_Dimension(x) + 1)), d -> d.geom), d -> NOT ST_IsEmpty(d)))))[1]`,
    // NULL when it cannot be cut (a GEOS exception: broken polygon, invalid result, nothing left). The caller keeps the original geometry.
    // Used inside a lambda, so no subquery: a one-element list lambda builds the cut result only once.
    `CREATE OR REPLACE TEMP MACRO kz_am_cut(x) AS list_transform([TRY(kz_am_pieces(x))],
        p -> CASE WHEN len(p) > 0 AND list_bool_and(list_transform(p, d -> ST_IsValid(d))) THEN p END)[1]`,
]

/** Geometry g (lon/lat) with the parts that need cutting cut (a Multi or a collection). Parts that cannot be cut stay as they are. Run ANTIMERIDIAN_MACROS_SQL first. */
export const AntimeridianCutSql = (g: string) => `ST_Collect(flatten(list_transform(ST_Dump(${g}),
    p -> CASE WHEN kz_am_needs(p.geom) THEN COALESCE(kz_am_cut(p.geom), [p.geom]) ELSE [p.geom] END)))`

/** Whether geometry g (lon/lat) is cut. Only geometries wider than 180 degrees overall are unpacked (ordinary rows cost only the bounding box). */
export const AntimeridianNeedsCutSql = (g: string) => `CASE WHEN ${g} IS NOT NULL AND ST_XMax(${g}) - ST_XMin(${g}) > 180
    THEN list_bool_or(list_transform(ST_Dump(${g}), p -> CASE WHEN kz_am_needs(p.geom) THEN kz_am_cut(p.geom) IS NOT NULL ELSE false END))
    ELSE false END`
