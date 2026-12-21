// World grid square code: the JIS X0410 Standard Grid Square (Hyojun Chiiki Mesh) extended worldwide by adding 2 digits. The grid of world-wide layers (geometry grid of a Plan).
// Source: ISO 24108-1:2025 Annex B (levels 1 to 6 are public knowledge, not covered by patents, and may be implemented independently; confirmed by the World Grid Square Laboratory).
// The formulas are written from the laboratory's public documents and Sato et al. (IEEE Big Data 2017, COMPSAC 2018); the laboratory's library code is not used.
// Everything is computed, so no external data is needed. Execution is DuckDB SQL macros (same design as jp.mesh). No functions are added on the PG side.
// The JS version (WorldMeshBounds and others) is used for guessing, row-count estimates and golden tests, and must give the same results as the SQL (api/test/golden/world_mesh.ts).
//
// Supported levels: 1 (6 digits), 2 (8 digits), 3 (10 digits), 4 (11 digits; 1/2), 5 (12 digits; 1/4), 6 (13 digits; 1/8).
// Finer levels (100 m, 50 m, 10 m, 1 m) would overlap the digit counts of level 6, so they would be separate grids. The SRID is fixed to 4326.
//
// Definition:
// - Level 1 is o (1 digit) + p (latitude, zero-padded to 3 digits) + u (longitude, zero-padded to 2 digits). o = 4x + 2y + z + 1 (x: 1 in the southern hemisphere,
//   y: 1 for west longitude, z: 1 when the absolute longitude is 100 degrees or more). Latitude 0 is north, longitude 0 is east, and an absolute longitude of exactly 100 gives z = 1.
// - Digits from p on are computed from the absolute values of latitude and longitude as in JIS X0410 (u is the integer part of the absolute longitude minus 100z).
//   So numbers grow outward from the equator and the prime meridian (and from longitude 100). They grow toward the south in the southern hemisphere and toward the west for west longitudes
//   (the 1 to 4 numbers of 1/2, 1/4, 1/8 follow this too: 3 and 4 are on the side far from the equator, 2 and 4 on the side far from the meridian).
// - A Japanese grid square is the same with "20" prepended (north, east, 100 degrees or more gives o = 2, and the zero-padded third digit of p is 0).
import type { GridDef } from "../types"

/**
 * Unit of calculation: 1/8 second (same as jp.mesh; the level 6 east-west width of 5.625 seconds becomes an integer). Values are counted as integers and divided into degrees
 * only once at the end, so boundary values agree with neighboring grid squares.
 */
export const WORLD_MESH_UNITS_PER_DEGREE = 3600 * 8
const U = WORLD_MESH_UNITS_PER_DEGREE

/** Digits and north-south height (1/8 second) per level (1 to 6). The east-west width is 1.5 times that. Every height divides 1 degree evenly (whole degrees are always boundaries). */
export const WORLD_MESH_LEVELS = [
    { level: 1, digits: 6, height: 40 * 60 * 8 },
    { level: 2, digits: 8, height: 5 * 60 * 8 },
    { level: 3, digits: 10, height: 30 * 8 },
    { level: 4, digits: 11, height: 15 * 8 },
    { level: 5, digits: 12, height: 7.5 * 8 },
    { level: 6, digits: 13, height: 3.75 * 8 },
] as const
export type WorldMeshLevel = typeof WORLD_MESH_LEVELS[number]["level"]

const H = WORLD_MESH_LEVELS.map(l => l.height) as number[]
const levelOf = (level: number) => WORLD_MESH_LEVELS.find(l => l.level === level) ?? null
const levelByDigits = (digits: number) => WORLD_MESH_LEVELS.find(l => l.digits === digits) ?? null

/** Upper limit of absolute latitude and longitude (1/8 second). Exactly this value (the poles, 180 degrees) belongs to the grid square just inside. */
const MAX_LAT = 90 * U
const MAX_LON = 180 * U
const LON_100 = 100 * U

/**
 * Absolute degrees -> integer 1/8 seconds (rounded down). Degrees x 28800 can land just below a boundary (1027439.9999...) because of floating-point error,
 * so 1e-6 units (about 3.5e-11 degrees) are added before rounding down. The SQL (kz_global_wm_units) uses the same expression.
 */
const UNITS_EPS = 1e-6
const toUnits = (deg: number, max: number) => Math.min(Math.floor(Math.abs(deg) * U + UNITS_EPS), max - 1)

/** Shape check (written to mean the same in RE2 and JS). p <= 134, and u <= 79 when z = 1, are checked numerically (wmValid). */
const WORLD_MESH_RE_SRC = "[1-8][0-9]{5}(?:[0-7]{2}(?:[0-9]{2}[1-4]{0,3})?)?"
const WORLD_MESH_RE = new RegExp(`^${WORLD_MESH_RE_SRC}$`)

/** Value -> code string (allows full-width digits, surrounding spaces, and "-" or space separators; same as SQL kz_global_wm_code) */
export const NormalizeWorldMeshCode = (v: string) =>
    v.trim().replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).replace(/[-\s]/g, "")

/** Range of level 1 numbers: latitude below 90 degrees (p <= 134), longitude below 180 degrees (u <= 79 when z = 1) */
const wmValid = (c: string) => Number(c.slice(1, 4)) <= 134 && (((Number(c[0]) - 1) & 1) === 0 || Number(c.slice(4, 6)) <= 79)

/** Absolute latitude and longitude (1/8 second) of the south-west corner (the side nearer the equator and meridian). The sign of o is the caller's job. */
const absCorner = (c: string) => {
    const d = (i: number) => Number(c[i - 1])
    const z = (d(1) - 1) & 1
    let lat = Number(c.slice(1, 4)) * H[0]
    let lon = Number(c.slice(4, 6)) * U + z * LON_100
    if (c.length >= 8) { lat += d(7) * H[1]; lon += d(8) * H[1] * 1.5 }
    if (c.length >= 10) { lat += d(9) * H[2]; lon += d(10) * H[2] * 1.5 }
    for (const [i, h] of [[11, H[3]], [12, H[4]], [13, H[5]]] as const) {
        if (c.length < i) { break }
        lat += Math.floor((d(i) - 1) / 2) * h
        lon += ((d(i) - 1) % 2) * h * 1.5
    }
    return { lat, lon }
}

/** Extent (degrees of longitude and latitude) and level of a grid square. Null if it is not a world grid square code (levels 1 to 6). */
export const WorldMeshBounds = (value: string): { minX: number, minY: number, maxX: number, maxY: number, level: WorldMeshLevel } | null => {
    const c = NormalizeWorldMeshCode(value)
    if (!WORLD_MESH_RE.test(c) || !wmValid(c)) { return null }
    const l = levelByDigits(c.length)
    if (!l) { return null }
    const o = Number(c[0]) - 1
    const south = (o & 4) !== 0
    const west = (o & 2) !== 0
    const { lat, lon } = absCorner(c)
    const h = l.height
    const w = h * 1.5
    const [minY, maxY] = south ? [-(lat + h), -lat] : [lat, lat + h]
    const [minX, maxX] = west ? [-(lon + w), -lon] : [lon, lon + w]
    // Turn -0 into 0 (golden tests and JSON must not distinguish -0 from 0)
    return { minX: minX / U + 0, minY: minY / U + 0, maxX: maxX / U + 0, maxY: maxY / U + 0, level: l.level }
}

/** North-south and east-west half numbers (0 / 1) -> number 1 to 4 of 1/2, 1/4, 1/8 */
const subDigit = (latHalf: number, lonHalf: number) => 1 + latHalf * 2 + lonHalf

/**
 * Longitude and latitude (degrees, 4326) -> code of the grid square containing the point. Null outside the range (beyond latitude +-90 or longitude +-180, or not a number).
 * A point on a boundary goes to the grid square on the side far from the equator and meridian (rounding down absolute values). The poles and longitude exactly 180 go to the square just inside.
 */
export const WorldMeshCode = (lon: number, lat: number, level: WorldMeshLevel): string | null => {
    if (!Number.isFinite(lon) || !Number.isFinite(lat) || Math.abs(lat) > 90 || Math.abs(lon) > 180 || !levelOf(level)) { return null }
    const a = toUnits(lat, MAX_LAT)
    const b0 = toUnits(lon, MAX_LON)
    const z = b0 >= LON_100 ? 1 : 0
    const b = b0 - z * LON_100
    const o = 4 * (lat < 0 ? 1 : 0) + 2 * (lon < 0 ? 1 : 0) + z + 1
    let code = `${o}${String(Math.floor(a / H[0])).padStart(3, "0")}${String(Math.floor(b / U)).padStart(2, "0")}`
    if (level >= 2) { code += `${Math.floor(a % H[0] / H[1])}${Math.floor(b % U / (H[1] * 1.5))}` }
    if (level >= 3) { code += `${Math.floor(a % H[1] / H[2])}${Math.floor(b % (H[1] * 1.5) / (H[2] * 1.5))}` }
    for (let i = 3; i < level; i++) {
        code += subDigit(Math.floor(a % H[i - 1] / H[i]), Math.floor(b % (H[i - 1] * 1.5) / (H[i] * 1.5)))
    }
    return code
}

/**
 * Range of grid indexes of grid squares covering a range ([west, south, east, north], 4326). i is the longitude direction and j the latitude direction, signed (south and west are negative).
 * Grid square j covers latitude [j*h, (j+1)*h]. Squares that only touch the boundary are included (the caller drops those that end up empty after clipping).
 * A range that crosses the antimeridian (west > east, RFC 7946 section 5.2) extends i1 up to one full turn (n) further (i0..i1 is walked eastward, and indexes are brought back into +-180 by cellIndex).
 * Beyond one full turn it is the whole world.
 */
const cellRange = (bbox: readonly [number, number, number, number], level: WorldMeshLevel) => {
    const l = levelOf(level)
    if (!l) { return null }
    const [west, south, east, north] = bbox
    if (![west, south, east, north].every(Number.isFinite) || south > north) { return null }
    const h = l.height
    const w = h * 1.5
    const n = 2 * MAX_LON / w
    const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)
    const i0 = clamp(Math.floor(west * U / w), -n / 2, n / 2 - 1)
    const i1 = clamp(Math.floor(east * U / w), -n / 2, n / 2 - 1) + (west > east ? n : 0)
    const whole = i1 - i0 + 1 > n
    return {
        h, w, n,
        i0: whole ? -n / 2 : i0, i1: whole ? n / 2 - 1 : i1,
        j0: clamp(Math.floor(south * U / h), -MAX_LAT / h, MAX_LAT / h - 1), j1: clamp(Math.floor(north * U / h), -MAX_LAT / h, MAX_LAT / h - 1),
    }
}

/** i of cellRange (extended past the antimeridian) -> index within +-180 */
const cellIndex = (i: number, n: number) => (i + n / 2) % n - n / 2

/** Number of grid squares covering a range (for row-count estimates; they are not enumerated). Counts ranges that cross the antimeridian (west > east) too. 0 if the range is invalid. */
export const WorldMeshCountInBBox = (bbox: readonly [number, number, number, number], level: WorldMeshLevel): number => {
    const r = cellRange(bbox, level)
    return r ? (r.i1 - r.i0 + 1) * (r.j1 - r.j0 + 1) : 0
}

/**
 * Grid that aligns a raster to grid squares. The range is one box (west < east, within +-180; a range that crosses the antimeridian is called once per box): the range (4326) rounded outward to
 * the boundaries of grid squares of that level ([west, south, east, north]), and the numbers of grid squares east-west and north-south. Passed to gdalwarp -te and -ts, one pixel becomes one grid square.
 * cols x rows is the row-count estimate (NoData squares do not become rows, so actual rows are at most this). The grid is symmetric about the equator and meridian and widths divide 1 degree evenly,
 * so rounding with signed indexes is fine. When a range edge lies exactly on a grid square boundary, no outer square is added (WorldMeshCountInBBox counts touching squares).
 * margin is the number of extra squares to widen by (stopping at the edge of the world). Null if the range is invalid.
 */
export const WorldMeshRasterGrid = (bbox: readonly [number, number, number, number], level: WorldMeshLevel, margin = 0) => {
    const l = levelOf(level)
    const [west, south, east, north] = bbox
    if (!l || ![west, south, east, north].every(Number.isFinite) || west >= east || south >= north) { return null }
    const h = l.height
    const w = h * 1.5
    const clamp = (v: number, lim: number) => Math.min(Math.max(v, -lim), lim)
    // Pull inward by the same width as toUnits before rounding, so the degrees x 28800 error does not land just outside a boundary
    const m = Math.max(0, Math.trunc(margin))
    const i0 = clamp(Math.floor((west * U + UNITS_EPS) / w) - m, MAX_LON / w)
    const i1 = clamp(Math.ceil((east * U - UNITS_EPS) / w) + m, MAX_LON / w)
    const j0 = clamp(Math.floor((south * U + UNITS_EPS) / h) - m, MAX_LAT / h)
    const j1 = clamp(Math.ceil((north * U - UNITS_EPS) / h) + m, MAX_LAT / h)
    if (i1 <= i0 || j1 <= j0) { return null }
    return { extent: [i0 * w / U, j0 * h / U, i1 * w / U, j1 * h / U] as [number, number, number, number], cols: i1 - i0, rows: j1 - j0 }
}

/**
 * Codes of grid squares covering a range (south to north, west to east; for a range that crosses the antimeridian (west > east), from the west edge past 180 to the east edge).
 * Null above limit (callers check the count first with WorldMeshCountInBBox). Same set and order as SQL kz_global_wm_cells.
 */
export const WorldMeshCodesInBBox = (bbox: readonly [number, number, number, number], level: WorldMeshLevel, limit = 100_000): string[] | null => {
    const r = cellRange(bbox, level)
    if (!r) { return [] }
    if ((r.i1 - r.i0 + 1) * (r.j1 - r.j0 + 1) > limit) { return null }
    const out: string[] = []
    for (let j = r.j0; j <= r.j1; j++) {
        for (let i = r.i0; i <= r.i1; i++) {
            // Code of the cell center (the center is half a cell from the boundary, so the rounding direction does not matter)
            out.push(WorldMeshCode((cellIndex(i, r.n) + 0.5) * r.w / U, (j + 0.5) * r.h / U, level)!)
        }
    }
    return out
}

/** Whether a column name looks like a grid square column (guessed only when the name looks like one) */
const WORLD_MESH_NAME_RE = /mesh|メッシュ|grid_?square/i

/** Guess: at least this share of non-empty values are codes */
const WORLD_MESH_RATIO = 0.9

/**
 * Whether a column looks like a world grid square code column: the name looks like a grid square, digit counts are uniform, and 90% or more are world grid square codes.
 * It is guessed after region pack grids (world-wide layers come last), so Japanese grid square codes are taken by jp.mesh first.
 */
export const LooksLikeWorldMeshColumn = (name: string, values: (string | null)[]): boolean => {
    if (!WORLD_MESH_NAME_RE.test(name)) { return false }
    const filled = values.filter((v): v is string => v !== null && v.trim() !== "").map(NormalizeWorldMeshCode)
    if (filled.length === 0) { return false }
    const ok = filled.filter(c => WorldMeshBounds(c) !== null)
    return ok.length >= filled.length * WORLD_MESH_RATIO && new Set(ok.map(c => c.length)).size === 1
}

// ------------------------------------------------------------------ DuckDB macros (same expressions as the JS version)

const heightCase = (by: string, key: "level" | "digits") => `CASE ${by} ${WORLD_MESH_LEVELS.map(l => `WHEN ${l[key]} THEN ${l.height}`).join(" ")} END`

/** Integer division, string type and lpad (spelled differently in DuckDB and PG) */
interface SqlDialect { div: string, text: string, lpad: string }
const DUCKDB_DIALECT: SqlDialect = { div: "//", text: "VARCHAR", lpad: "lpad" }
const PG_DIALECT: SqlDialect = { div: "/", text: "text", lpad: "pg_catalog.lpad" }

/**
 * Expressions for the code digits (p and u of level 1, and the digits added at levels 2 to 6). a and b are the integer 1/8 seconds of absolute latitude and longitude (b has 100 degrees subtracted
 * when it is 100 or more; it is never negative, so integer-division truncation equals floor). The DuckDB macros and the PG expression (WorldMeshPgSql) use the same expressions.
 */
const codeParts = (a: string, b: string, d: SqlDialect): string[] => {
    const t = (e: string) => `CAST(${e} AS ${d.text})`
    const sub = (k: number) => t(`1 + ${a} % ${H[k - 1]} ${d.div} ${H[k]} * 2 + ${b} % ${H[k - 1] * 1.5} ${d.div} ${H[k] * 1.5}`)
    return [
        `${d.lpad}(${t(`${a} ${d.div} ${H[0]}`)}, 3, '0') || ${d.lpad}(${t(`${b} ${d.div} ${U}`)}, 2, '0')`,
        `${t(`${a} % ${H[0]} ${d.div} ${H[1]}`)} || ${t(`${b} % ${U} ${d.div} ${H[1] * 1.5}`)}`,
        `${t(`${a} % ${H[1]} ${d.div} ${H[2]}`)} || ${t(`${b} % ${H[1] * 1.5} ${d.div} ${H[2] * 1.5}`)}`,
        sub(3), sub(4), sub(5),
    ]
}

/**
 * kz_global_wm_polygon(v): value (any type) -> polygon (NULL if not a world grid square code)
 * kz_global_wm_code_at(lon, lat, level): point -> code (NULL outside the range)
 * kz_global_wm_cells(west, south, east, north, level): codes of grid squares covering a range (table macro; column code)
 */
const WORLD_MESH_MACROS_SQL: string[] = [
    // RE2 \s matches only ASCII whitespace. Full-width spaces are removed too, to match JS \s
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_code(v) AS regexp_replace(translate(trim(CAST(v AS VARCHAR)), '０１２３４５６７８９', '0123456789'), '[-\\s　]', '', 'g')",
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_d(c, i) AS CASE WHEN length(c) >= i THEN CAST(substr(c, i, 1) AS BIGINT) ELSE 0 END",
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_sub_y(c, i) AS CASE WHEN length(c) >= i THEN (CAST(substr(c, i, 1) AS BIGINT) - 1) // 2 ELSE 0 END",
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_sub_x(c, i) AS CASE WHEN length(c) >= i THEN (CAST(substr(c, i, 1) AS BIGINT) - 1) % 2 ELSE 0 END",
    // Bits of o - 1: 4 = southern hemisphere, 2 = west longitude, 1 = longitude 100 degrees or more
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_o(c) AS CAST(substr(c, 1, 1) AS BIGINT) - 1",
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_h(c) AS ${heightCase("length(c)", "digits")}`,
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_level_h(lv) AS ${heightCase("lv", "level")}`,
    // AND evaluation order is not guaranteed, so numbers that may be read before the shape is checked use TRY_CAST
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_valid(c) AS regexp_full_match(c, '${WORLD_MESH_RE_SRC}') AND length(c) IN (${WORLD_MESH_LEVELS.map(l => l.digits).join(", ")})
        AND TRY_CAST(substr(c, 2, 3) AS BIGINT) <= 134 AND ((TRY_CAST(substr(c, 1, 1) AS BIGINT) - 1) % 2 = 0 OR TRY_CAST(substr(c, 5, 2) AS BIGINT) <= 79)`,
    // Corner nearer the equator and meridian (absolute latitude and longitude, 1/8 second)
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_alat(c) AS CAST(substr(c, 2, 3) AS BIGINT) * ${H[0]}
        + kz_global_wm_d(c, 7) * ${H[1]} + kz_global_wm_d(c, 9) * ${H[2]}
        + kz_global_wm_sub_y(c, 11) * ${H[3]} + kz_global_wm_sub_y(c, 12) * ${H[4]} + kz_global_wm_sub_y(c, 13) * ${H[5]}`,
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_alon(c) AS CAST(substr(c, 5, 2) AS BIGINT) * ${U} + kz_global_wm_o(c) % 2 * ${LON_100}
        + kz_global_wm_d(c, 8) * ${H[1] * 1.5} + kz_global_wm_d(c, 10) * ${H[2] * 1.5}
        + kz_global_wm_sub_x(c, 11) * ${H[3] * 1.5} + kz_global_wm_sub_x(c, 12) * ${H[4] * 1.5} + kz_global_wm_sub_x(c, 13) * ${H[5] * 1.5}`,
    // South and west flip the sign so the far side becomes min (+ 0.0 turns -0 into 0)
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_envelope(c) AS CASE WHEN kz_global_wm_valid(c) THEN ST_MakeEnvelope(
        CASE WHEN (kz_global_wm_o(c) & 2) = 0 THEN kz_global_wm_alon(c) ELSE -(kz_global_wm_alon(c) + kz_global_wm_h(c) * 3 // 2) END / ${U}.0 + 0.0,
        CASE WHEN (kz_global_wm_o(c) & 4) = 0 THEN kz_global_wm_alat(c) ELSE -(kz_global_wm_alat(c) + kz_global_wm_h(c)) END / ${U}.0 + 0.0,
        CASE WHEN (kz_global_wm_o(c) & 2) = 0 THEN kz_global_wm_alon(c) + kz_global_wm_h(c) * 3 // 2 ELSE -kz_global_wm_alon(c) END / ${U}.0 + 0.0,
        CASE WHEN (kz_global_wm_o(c) & 4) = 0 THEN kz_global_wm_alat(c) + kz_global_wm_h(c) ELSE -kz_global_wm_alat(c) END / ${U}.0 + 0.0) END`,
    "CREATE OR REPLACE TEMP MACRO kz_global_wm_polygon(v) AS kz_global_wm_envelope(kz_global_wm_code(v))",
    // Absolute degrees -> integer 1/8 seconds (same as toUnits in JS; exactly max goes to the square just inside)
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_units(deg, mx) AS least(CAST(floor(abs(deg) * ${U} + ${UNITS_EPS}) AS BIGINT), mx - 1)`,
    // Point -> code. a and b are absolute latitude and longitude (b has 100 degrees subtracted when it is 100 or more)
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_code_ab(a, b, o, lv) AS
        CAST(o AS VARCHAR) || ${codeParts("a", "b", DUCKDB_DIALECT).map((part, i) => i === 0 ? part : `CASE WHEN lv >= ${i + 1} THEN ${part} ELSE '' END`).join("\n        || ")}`,
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_code_at(lon, lat, lv) AS CASE
        WHEN lon IS NULL OR lat IS NULL OR NOT isfinite(lon) OR NOT isfinite(lat) OR abs(lat) > 90 OR abs(lon) > 180 OR lv NOT BETWEEN 1 AND 6 THEN NULL
        ELSE kz_global_wm_code_ab(
            kz_global_wm_units(lat, ${MAX_LAT}),
            kz_global_wm_units(lon, ${MAX_LON}) - CASE WHEN kz_global_wm_units(lon, ${MAX_LON}) >= ${LON_100} THEN ${LON_100} ELSE 0 END,
            4 * CASE WHEN lat < 0 THEN 1 ELSE 0 END + 2 * CASE WHEN lon < 0 THEN 1 ELSE 0 END
                + CASE WHEN kz_global_wm_units(lon, ${MAX_LON}) >= ${LON_100} THEN 1 ELSE 0 END + 1,
            lv) END`,
    // Range -> range of grid indexes (same as cellRange in JS: for west > east across the antimeridian, i1 extends one full turn n, and beyond one turn it is the whole world)
    // -> code of the center (indexes are brought back into +-180 like cellIndex). 0 rows if the range is invalid
    `CREATE OR REPLACE TEMP MACRO kz_global_wm_cells(west, south, east, north, lv) AS TABLE
        SELECT kz_global_wm_code_at(((i + r.n // 2) % r.n - r.n // 2 + 0.5) * r.w / ${U}.0, (j + 0.5) * r.h / ${U}.0, lv) AS code
        FROM (SELECT h, w, n, j0, j1,
                CASE WHEN a1 - a0 + 1 > n THEN -(n // 2) ELSE a0 END AS i0,
                CASE WHEN a1 - a0 + 1 > n THEN n // 2 - 1 ELSE a1 END AS i1
            FROM (SELECT h, w, n,
                    greatest(least(CAST(floor(west * ${U} / w) AS BIGINT), n // 2 - 1), -(n // 2)) AS a0,
                    greatest(least(CAST(floor(east * ${U} / w) AS BIGINT), n // 2 - 1), -(n // 2)) + CASE WHEN west > east THEN n ELSE 0 END AS a1,
                    greatest(least(CAST(floor(south * ${U} / h) AS BIGINT), ${MAX_LAT} // h - 1), -(${MAX_LAT} // h)) AS j0,
                    greatest(least(CAST(floor(north * ${U} / h) AS BIGINT), ${MAX_LAT} // h - 1), -(${MAX_LAT} // h)) AS j1
                FROM (SELECT h, w, 2 * (${MAX_LON} // w) AS n
                    FROM (SELECT CAST(kz_global_wm_level_h(lv) AS BIGINT) AS h, CAST(kz_global_wm_level_h(lv) * 3 // 2 AS BIGINT) AS w))
                WHERE south <= north) q) r,
            range(r.j0, r.j1 + 1) tj(j), range(r.i0, r.i1 + 1) ti(i)
        ORDER BY j, i`,
]

/**
 * PG SQL expressions. The shapes for code_join and geocoding are built inside PG, so splitting into grid squares also happens inside PG. Returns the same expressions as the DuckDB macros,
 * fixed to a given level. No functions are added to PG (the expressions are only embedded in statements). Built-in functions are qualified with pg_catalog.
 * SECURITY (SQL expression): argument expressions are made by the caller (columns, results of PostGIS functions); user strings never enter. When changing: keep it that way.
 */
export const WorldMeshPgSql = (level: WorldMeshLevel) => {
    const lv = levelOf(level)!
    const h = lv.height
    const w = h * 1.5
    const parts = codeParts("kz_wm.a", "kz_wm.b", PG_DIALECT).slice(0, level)
    /** Builds the code from the subquery kz_wm that has a, b and o (computed once with LATERAL) */
    const code = (sub: string) => `(SELECT CAST(kz_wm.o AS text) || ${parts.join(" || ")} FROM (${sub}) AS kz_wm)`
    const units = (deg: string, max: number) =>
        `LEAST(CAST(pg_catalog.floor(pg_catalog.abs(${deg}) * ${U} + ${UNITS_EPS}) AS bigint), ${max - 1})`
    const index = (deg: string, size: number, max: number) =>
        `GREATEST(LEAST(CAST(pg_catalog.floor((${deg}) * ${U} / ${size}) AS bigint), ${max / size - 1}), ${-(max / size)})`
    return {
        /** East-west and north-south width of the grid (integer 1/8 seconds) */
        width: w,
        height: h,
        /** Point (longitude and latitude expressions) -> code (same as kz_global_wm_code_at; NULL outside the range or for NaN) */
        pointCode: (lon: string, lat: string) => `CASE
            WHEN (${lon}) IS NULL OR (${lat}) IS NULL OR (${lon}) = 'NaN'::float8 OR (${lat}) = 'NaN'::float8 OR pg_catalog.abs(${lat}) > 90 OR pg_catalog.abs(${lon}) > 180 THEN NULL
            ELSE ${code(`SELECT kz_u.a, kz_u.lb - CASE WHEN kz_u.lb >= ${LON_100} THEN ${LON_100} ELSE 0 END AS b,
                4 * CASE WHEN (${lat}) < 0 THEN 1 ELSE 0 END + 2 * CASE WHEN (${lon}) < 0 THEN 1 ELSE 0 END + CASE WHEN kz_u.lb >= ${LON_100} THEN 1 ELSE 0 END + 1 AS o
                FROM (SELECT ${units(lat, MAX_LAT)} AS a, ${units(lon, MAX_LON)} AS lb) AS kz_u`)} END`,
        /** Range (degree expressions) -> range of grid indexes (same as kz_global_wm_cells). i is east-west and j north-south; 0 is north and east of the equator and meridian */
        cellRange: (west: string, south: string, east: string, north: string) => ({
            i0: index(west, w, MAX_LON), i1: index(east, w, MAX_LON), j0: index(south, h, MAX_LAT), j1: index(north, h, MAX_LAT),
        }),
        /** Grid index (bigint expression) -> code */
        cellCode: (i: string, j: string) => code(`SELECT kz_c.a, kz_c.lb - CASE WHEN kz_c.lb >= ${LON_100} THEN ${LON_100} ELSE 0 END AS b,
                4 * CASE WHEN (${j}) < 0 THEN 1 ELSE 0 END + 2 * CASE WHEN (${i}) < 0 THEN 1 ELSE 0 END + CASE WHEN kz_c.lb >= ${LON_100} THEN 1 ELSE 0 END + 1 AS o
                FROM (SELECT CASE WHEN (${j}) >= 0 THEN (${j}) ELSE -(${j}) - 1 END * ${h} AS a, CASE WHEN (${i}) >= 0 THEN (${i}) ELSE -(${i}) - 1 END * ${w} AS lb) AS kz_c`),
        /** Grid index -> extent (degrees; counted as integers and divided once, so the same values as kz_global_wm_polygon) */
        cellBounds: (i: string, j: string) => [
            `CAST((${i}) * ${w} AS float8) / ${U}`, `CAST((${j}) * ${h} AS float8) / ${U}`,
            `CAST(((${i}) + 1) * ${w} AS float8) / ${U}`, `CAST(((${j}) + 1) * ${h} AS float8) / ${U}`,
        ] as const,
    }
}

export const WORLD_MESH: GridDef = {
    id: "global.world_mesh",
    aliases: ["world_mesh"],
    label: { en_US: "world grid square code" },
    hint: {
        en_US: "Builds polygons from world grid square codes (1st–6th levels, 6–13 digits): the Japanese standard grid squares extended to the world with 2 leading digits. The SRID is 4326. Source: ISO 24108-1 Annex B.",
    },
    srid: 4326,
    bounds: WorldMeshBounds,
    looksLike: LooksLikeWorldMeshColumn,
    macros: WORLD_MESH_MACROS_SQL,
    sql: "kz_global_wm_polygon({value})",
    ai: "\"global.world_mesh\" for world grid square codes (世界メッシュコード, 6–13 digits)",
}
