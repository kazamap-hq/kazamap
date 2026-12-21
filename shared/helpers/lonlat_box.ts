/**
 * Shared functions for handling lon/lat extents (4326) correctly across the antimeridian.
 * An extent is always held as 1 or 2 boxes (LonLatBoxes): one box if it does not cross, otherwise [west, south, 180, north] and [-180, south, east, north].
 * Every box has west <= east and longitudes within +-180. Code that builds an extent first finds the narrower longitude arc, then splits it.
 * Only when fitting a map is it turned back into a single frame (FitBoundsOf, MapLibre style with east + 360)
 */

/** [west, south, east, north]. west <= east, longitude within +-180, latitude within +-90 */
export type LonLatBox = [number, number, number, number]
/** An extent (1 or 2 boxes; if 2, in the order [west, south, 180, north] then [-180, south, east, north]) */
export type LonLatBoxes = LonLatBox[]

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isLat = (v: unknown): v is number => isNum(v) && v >= -90 && v <= 90
const isLon = (v: unknown): v is number => isNum(v) && v >= -180 && v <= 180
/** Whether it is a box with west <= east, within +-180 and south <= north */
const isBox = (v: unknown): v is LonLatBox => Array.isArray(v) && v.length === 4
    && isLon(v[0]) && isLat(v[1]) && isLon(v[2]) && isLat(v[3]) && v[0] <= v[2] && v[1] <= v[3]

/**
 * Turns one box into 1 or 2 boxes. west > east (RFC 7946 section 5.2) and east > 180 (the map convention of east + 360, e.g. wrapped values from getBounds)
 * are treated as crossing the antimeridian and split in two. A side that would have zero width (west exactly 180, east exactly -180) is dropped. null if malformed
 */
export const SplitBBox = (bbox: readonly number[]): LonLatBoxes | null => {
    if (bbox.length !== 4) { return null }
    const [w, s, e, n] = bbox
    if (!isLon(w) || !isLat(s) || !isLat(n) || s > n || !isNum(e)) { return null }
    if (w <= e && e <= 180) { return [[w, s, e, n]] }
    // Crossing: bring the east edge back within +-180 (subtract 360 if east > 180). A width above 360 (east passing west) is rejected
    const east = e > 180 ? e - 360 : e
    if (!isLon(east) || east >= w) { return null }
    // Both sides zero width (exactly on the antimeridian): a single box for that line
    if (w === 180 && east === -180) { return [[180, s, 180, n]] }
    return [...w < 180 ? [[w, s, 180, n] as LonLatBox] : [], ...east > -180 ? [[-180, s, east, n] as LonLatBox] : []]
}

/**
 * Reads a human-written extent (pack contracts, seed API, app.yaml, etc.).
 * Either one [w, s, e, n] (an ordinary box if it does not cross; west > east or east > 180 is split in two by SplitBBox) or an array of 1-2 boxes.
 * Boxes in an array must each have west <= east within +-180; with two, one has east 180 and the other west -180, with the same south and north (not overlapping).
 * Returns LonLatBoxes in the canonical order. null if malformed
 */
export const ParseLonLatBoxes = (v: unknown): LonLatBoxes | null => {
    if (!Array.isArray(v) || !v.length) { return null }
    if (v.every(isNum)) { return SplitBBox(v) }
    if (v.length > 2 || !v.every(isBox)) { return null }
    if (v.length === 1) { return [[...v[0]]] }
    const east = v.find(b => b[2] === 180 && b[0] > -180)
    const west = v.find(b => b !== east && b[0] === -180)
    if (!east || !west || east[1] !== west[1] || east[3] !== west[3] || west[2] >= east[0]) { return null }
    return [[...east], [...west]]
}

/** Builds boxes from the narrower arc of a list of longitude spans (west <= east) (UnionBoxes: the side opposite the largest gap of the union). Latitude is the overall min and max. null if there are no spans */
const arcOf = (spans: readonly (readonly [number, number])[], south: number, north: number): LonLatBoxes | null => {
    if (!spans.length) { return null }
    // Merge overlapping spans (spans joined at the antimeridian, [-180, ...] and [..., 180], are treated as a gap of 0 below)
    const sorted = [...spans].sort((a, b) => a[0] - b[0])
    const merged: [number, number][] = []
    for (const [w, e] of sorted) {
        const last = merged.at(-1)
        if (last && w <= last[1]) { last[1] = Math.max(last[1], e) } else { merged.push([w, e]) }
    }
    // The arc opposite the largest gap is the narrower one. If the gap across the antimeridian (east end -> west end + 360) is the largest (or ties), do not split
    let gap = merged[0][0] + 360 - merged.at(-1)![1]
    let cut = -1
    for (let i = 0; i + 1 < merged.length; i++) {
        const g = merged[i + 1][0] - merged[i][1]
        if (g > gap) { gap = g; cut = i }
    }
    if (cut < 0) { return [[merged[0][0], south, merged.at(-1)![1], north]] }
    return SplitBBox([merged[cut + 1][0], south, merged[cut][1], north])
}

/** Wraps longitude into +-180 (for data written beyond 180; exactly 180 is kept) */
const wrapLon = (lon: number) => lon >= -180 && lon <= 180 ? lon : ((lon + 180) % 360 + 360) % 360 - 180

/**
 * Extent of points (the narrower longitude arc; longitudes outside +-180 are shifted by 360 into range). null if there are no finite points.
 * Same as the SQL side: the narrower of min/max over the original longitudes and over the shifted ones (negatives + 360) (NarrowerBoxes). One pass, no sorting
 */
export const BoxesOfPoints = (points: Iterable<readonly [number, number]>): LonLatBoxes | null => {
    let west = Infinity
    let east = -Infinity
    let shiftedWest = Infinity
    let shiftedEast = -Infinity
    let south = Infinity
    let north = -Infinity
    for (const [lon, lat] of points) {
        if (!isNum(lon) || !isLat(lat)) { continue }
        const x = wrapLon(lon)
        const shifted = x < 0 ? x + 360 : x
        west = Math.min(west, x)
        east = Math.max(east, x)
        shiftedWest = Math.min(shiftedWest, shifted)
        shiftedEast = Math.max(shiftedEast, shifted)
        south = Math.min(south, lat)
        north = Math.max(north, lat)
    }
    return west > east ? null : NarrowerBoxes([west, south, east, north], [shiftedWest, south, shiftedEast, north])
}

/** Union of extents (re-taken as the narrower arc). Skips null and empty; null if nothing remains */
export const UnionBoxes = (list: Iterable<LonLatBoxes | null | undefined>): LonLatBoxes | null => {
    const spans: [number, number][] = []
    let south = Infinity
    let north = -Infinity
    for (const boxes of list) {
        for (const [w, s, e, n] of boxes ?? []) {
            spans.push([w, e])
            south = Math.min(south, s)
            north = Math.max(north, n)
        }
    }
    return arcOf(spans, south, north)
}

/**
 * A single frame for the map ([west, south, east, north]; MapLibre fitBounds). A crossing extent uses east + 360 (east exceeds 180).
 * The input need not be in canonical order (it is re-taken with UnionBoxes). null if empty
 */
export const FitBoundsOf = (boxes: LonLatBoxes | null | undefined): [number, number, number, number] | null => {
    const u = UnionBoxes([boxes])
    if (!u) { return null }
    const [w, s, e, n] = u[0]
    return u.length === 1 ? [w, s, e, n] : [w, s, u[1][2] + 360, n]
}

/** Width and height (degrees) and center ([lng, lat], longitude within +-180) of an extent. null if empty */
export const BoxesSpan = (boxes: LonLatBoxes | null | undefined): { width: number, height: number, center: [number, number] } | null => {
    const f = FitBoundsOf(boxes)
    if (!f) { return null }
    const [w, s, e, n] = f
    const lon = (w + e) / 2
    return { width: e - w, height: n - s, center: [lon > 180 ? lon - 360 : lon, (s + n) / 2] }
}

/** Whether a point is in the extent (in any box) */
export const PointInBoxes = (lon: number, lat: number, boxes: readonly LonLatBox[]): boolean =>
    boxes.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n)

/** Whether a longitude is within the extent's east-west range (in any box) */
export const LonInBoxes = (lon: number, boxes: readonly LonLatBox[]): boolean =>
    boxes.some(([w, , e]) => lon >= w && lon <= e)

// ------------------------------------------------------------------ Narrower arc in SQL

/**
 * Expression that shifts longitude to 0-360 in DuckDB etc. (same as PostGIS ST_ShiftLongitude: +360 for negatives).
 * Take min/max over both the original and the shifted longitudes and choose the narrower with NarrowerBoxes
 */
export const ShiftLonSql = (lon: string): string => `(CASE WHEN (${lon}) < 0 THEN (${lon}) + 360 ELSE (${lon}) END)`

/**
 * Takes the narrower of the original box and the box measured after shifting longitude (ST_ShiftLongitude, ShiftLonSql), as LonLatBoxes.
 * On PG, only when the current box (ST_EstimatedExtent or ST_Extent) is wider than 180 degrees, re-measure ST_Extent(ST_ShiftLongitude(g)) and pass it as shifted
 * (world-wide data is wide either way and keeps the original box). The original box is used if shifted is missing or not narrower. null if malformed
 */
export const NarrowerBoxes = (plain: readonly number[] | null | undefined, shifted?: readonly number[] | null): LonLatBoxes | null => {
    const box = plain && SplitBBox(plain)
    if (!box || box.length !== 1) { return box ?? null }
    if (!shifted || shifted.length !== 4 || !shifted.every(isNum) || shifted[2] - shifted[0] >= box[0][2] - box[0][0]) { return box }
    const [w, s, e, n] = shifted
    // Shifted longitudes are 0-360. Use them only when the box crosses 180 (west <= 180 < east). When it does not cross (east only reaches 180),
    // -180 merely overlapped 180 and shrank the box: a world-wide rectangle (vertices only at exactly -180 and 180) would become the line at 180, i.e. half a world.
    // SplitBBox splits east > 180 in two
    return w <= 180 && e > 180 ? SplitBBox([w, s, e, n]) : box
}
