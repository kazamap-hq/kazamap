// Golden test for the lon/lat range box (shared/helpers/lonlat_box.ts). Runs regardless of packs (golden:common). Uses no DB (DuckDB only).
//
// - five cases (not crossing, crossing, exactly +-180, whole world, empty), with the functions that build (BoxesOfPoints, UnionBoxes, NarrowerBoxes), read (ParseLonLatBoxes, SplitBBox) and
//   use (FitBoundsOf, BoxesSpan, PointInBoxes) boxes
// - schema of the manifest bbox (one box, west > east, array of boxes) and recommended.view (east > 180); LonInBBox / PointInBBox of plugin-api
// - BBoxView (one frame of the map), ShiftLonSql (the narrower arc in DuckDB), ParseMapView (map.default_view.bbox of app.yaml)
//
//   cd api && npx tsx test/golden/lonlat_box.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "lonlat_box.golden.json")

const { BoxesOfPoints, BoxesSpan, FitBoundsOf, LonInBoxes, NarrowerBoxes, ParseLonLatBoxes, PointInBoxes, ShiftLonSql, SplitBBox, UnionBoxes } =
    await import("kazamap-shared/helpers/lonlat_box")
const { LonInBBox, PluginManifestSchema, PointInBBox } = await import("kazamap-shared/plugin/types")
const { BBoxView, ParseMapView } = await import("kazamap-shared/types/map")
const { CountTiles, TileRangeAt } = await import("kazamap-shared/helpers/tile_grid")
// Enumeration of tile-server (PMTiles export and seed; tile-server has no golden, so it is checked here)
const { EnumerateTiles } = await import("../../../tile-server/src/manager/tile_enum")
const { OpenIngestDuckDB } = await import("../../src/manager/ingest/duckdb")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)
const result: Record<string, unknown> = {}

// Aleutians (172E-180 and 180-165W), Fiji (177 to -178), Japan, on the 180 line, whole world
const ALEUTIAN: [number, number][] = [[172.4, 52.9], [179.9, 51.4], [-179.9, 51.8], [-165.0, 54.1]]
const FIJI: [number, number][] = [[177.2, -17.8], [179.99, -16.5], [-178.5, -18.9]]
const JAPAN: [number, number][] = [[122.9, 24.4], [153.98, 20.4], [145.8, 45.5]]
const ON_LINE: [number, number][] = [[180, 10], [-180, 20]]
const WORLD: [number, number][] = [[-180, -90], [-60, 0], [60, 0], [180, 90]]
const WORLD_RECT: [number, number][] = [[-180, -85], [180, -85], [180, 85], [-180, 85]]

// ------------------------------------------------------------------ 1. range of points (BoxesOfPoints)
const ofPoints = {
    japan: BoxesOfPoints(JAPAN),
    aleutian: BoxesOfPoints(ALEUTIAN),
    fiji: BoxesOfPoints(FIJI),
    on_line: BoxesOfPoints(ON_LINE),
    world: BoxesOfPoints(WORLD),
    empty: BoxesOfPoints([]),
    not_finite: BoxesOfPoints([[NaN, 0], [0, 100]]),
    // Data written past 180 degrees (170 to 190) is first put inside +-180
    beyond_180: BoxesOfPoints([[170, 0], [190, 1]]),
    single: BoxesOfPoints([[139.7, 35.7]]),
    // A whole-world rectangle (four corners only; four corners and edge midpoints, as in SourceBounds of a world raster) and the same plus a point at 10E
    world_rect: BoxesOfPoints(WORLD_RECT),
    world_rect_mid: BoxesOfPoints([...WORLD_RECT, [0, -85], [0, 85], [-180, 0], [180, 0]]),
    world_rect_point: BoxesOfPoints([...WORLD_RECT, [10, 0]]),
    // Exactly 180 (the same line as -180) and 170W
    from_180: BoxesOfPoints([[180, 0], [-170, 1]]),
}
result["1 BoxesOfPoints"] = ofPoints
check("1 Japan is one box", same(ofPoints.japan, [[122.9, 20.4, 153.98, 45.5]]))
check("1 the Aleutians are two boxes", same(ofPoints.aleutian, [[172.4, 51.4, 180, 54.1], [-180, 51.4, -165, 54.1]]))
check("1 Fiji is two boxes", same(ofPoints.fiji, [[177.2, -18.9, 180, -16.5], [-180, -18.9, -178.5, -16.5]]))
// Points at only 180 and -180 cannot be told from the four corners of a whole-world rectangle, so the wider one (a world-wide band; a GeoJSON line is drawn that way on the map too)
check("1 only 180 and -180 give a world-wide band", same(ofPoints.on_line, [[-180, 10, 180, 20]]))
// If points are every 120 degrees (-180 and 180 are the same line), the narrower is the arc cut at 0 degrees (60 to 300 in shifted longitude), width 240
check("1 points every 120 degrees give width 240", same(ofPoints.world, [[60, -90, 180, 90], [-180, -90, -60, 90]]))
check("1 a world-wide rectangle is the whole world (not half of it at the 180 line)", (["world_rect", "world_rect_mid", "world_rect_point"] as const).every(k => same(ofPoints[k], [[-180, -85, 180, 85]])))
check("1 exactly 180 and 170 degrees west give one box in the western hemisphere", same(ofPoints.from_180, [[-180, 0, -170, 1]]))
check("1 empty and non-finite points give null", ofPoints.empty === null && ofPoints.not_finite === null)
check("1 beyond 180 gives two boxes", same(ofPoints.beyond_180, [[170, 0, 180, 1], [-180, 0, -170, 1]]))

// ------------------------------------------------------------------ 2. reading (ParseLonLatBoxes, SplitBBox)
const parse = {
    plain: ParseLonLatBoxes([122, 20, 154, 46]),
    west_gt_east: ParseLonLatBoxes([144, -15, -64, 72]),
    east_plus_360: ParseLonLatBoxes([144, -15, 296, 72]),
    array_one: ParseLonLatBoxes([[122, 20, 154, 46]]),
    array_two: ParseLonLatBoxes([[144, -15, 180, 72], [-180, -15, -64, 72]]),
    array_two_reversed: ParseLonLatBoxes([[-180, -15, -64, 72], [144, -15, 180, 72]]),
    world: ParseLonLatBoxes([-180, -90, 180, 90]),
    west_180: ParseLonLatBoxes([180, 0, -170, 10]),
    east_minus_180: ParseLonLatBoxes([170, 0, -180, 10]),
    // Invalid shapes
    bad_lat: ParseLonLatBoxes([0, -91, 10, 0]),
    bad_south_north: ParseLonLatBoxes([0, 10, 10, 0]),
    bad_over_360: ParseLonLatBoxes([-180, 0, 200, 10]),
    bad_east_540: ParseLonLatBoxes([10, 0, 540, 10]),
    bad_length: ParseLonLatBoxes([0, 0, 10]),
    bad_array_west_gt_east: ParseLonLatBoxes([[144, -15, -64, 72]]),
    bad_array_three: ParseLonLatBoxes([[0, 0, 1, 1], [2, 0, 3, 1], [4, 0, 5, 1]]),
    bad_array_not_split: ParseLonLatBoxes([[0, 0, 10, 10], [20, 0, 30, 10]]),
    bad_array_lat_differs: ParseLonLatBoxes([[144, -15, 180, 72], [-180, -14, -64, 72]]),
    bad_array_overlap: ParseLonLatBoxes([[100, 0, 180, 10], [-180, 0, 120, 10]]),
    bad_empty: ParseLonLatBoxes([]),
    bad_string: ParseLonLatBoxes("0,0,1,1"),
    bad_null: ParseLonLatBoxes(null),
}
result["2 ParseLonLatBoxes"] = parse
const US = [[144, -15, 180, 72], [-180, -15, -64, 72]]
check("2 a single box that does not cross stays as it is", same(parse.plain, [[122, 20, 154, 46]]) && same(parse.array_one, [[122, 20, 154, 46]]))
check("2 west > east, east + 360 and an array of boxes (in any order) give the same two boxes",
    [parse.west_gt_east, parse.east_plus_360, parse.array_two, parse.array_two_reversed].every(v => same(v, US)))
check("2 the whole world is one box", same(parse.world, [[-180, -90, 180, 90]]))
check("2 the side where west is exactly 180 or east is exactly -180 is dropped", same(parse.west_180, [[-180, 0, -170, 10]]) && same(parse.east_minus_180, [[170, 0, 180, 10]]))
check("2 invalid shapes give null", Object.entries(parse).filter(([k]) => k.startsWith("bad_")).every(([, v]) => v === null))
check("2 SplitBBox matches a single box of ParseLonLatBoxes", same(SplitBBox([144, -15, -64, 72]), US) && SplitBBox([0, 0, 1]) === null)

// ------------------------------------------------------------------ 3. union of ranges (UnionBoxes)
const union = {
    japan_aleutian: UnionBoxes([ofPoints.japan, ofPoints.aleutian]),
    us_parts: UnionBoxes([[[144, 13, 146, 21]], [[-125, 24, -66, 49]], ofPoints.aleutian, [[-180, 51, -130, 72]]]),
    // Boxes on the east and west sides connect on the antimeridian
    both_sides: UnionBoxes([[[170, 0, 180, 10]], [[-180, 0, -170, 10]]]),
    with_nulls: UnionBoxes([null, undefined, [], ofPoints.japan]),
    empty: UnionBoxes([]),
    world: UnionBoxes([[[-180, -90, 0, 90]], [[0, -90, 180, 90]]]),
}
result["3 UnionBoxes"] = union
check("3 Japan + the Aleutians do not become one box but two (122.9 to -165)", same(union.japan_aleutian, [[122.9, 20.4, 180, 54.1], [-180, 20.4, -165, 54.1]]))
check("3 the union of US parts is 144 to -66", same(union.us_parts, [[144, 13, 180, 72], [-180, 13, -66, 72]]))
check("3 two boxes joined at the antimeridian", same(union.both_sides, [[170, 0, 180, 10], [-180, 0, -170, 10]]))
check("3 null and empty are skipped", same(union.with_nulls, ofPoints.japan) && union.empty === null)
check("3 the whole world", same(union.world, [[-180, -90, 180, 90]]))

// ------------------------------------------------------------------ 4. map frame (FitBoundsOf, BoxesSpan, BBoxView)
const fit = {
    japan: FitBoundsOf(ofPoints.japan),
    aleutian: FitBoundsOf(ofPoints.aleutian),
    us_reversed: FitBoundsOf([[-180, -15, -64, 72], [144, -15, 180, 72]]),
    world: FitBoundsOf([[-180, -90, 180, 90]]),
    empty: FitBoundsOf(null),
}
const span = {
    japan: BoxesSpan(ofPoints.japan),
    us: BoxesSpan(US as [number, number, number, number][]),
    fiji: BoxesSpan(ofPoints.fiji),
    empty: BoxesSpan([]),
}
const view = {
    us_manifest_old: BBoxView([144, -15, -64, 72]),
    us_manifest_array: BBoxView(US),
    us_recommended: BBoxView([-125, 24, -66.9, 49.5]),
    east_plus_360: BBoxView([144, -15, 296, 72]),
    bad: BBoxView([0, 10, 1, 0]),
}
result["4 FitBoundsOf"] = fit
result["4 BoxesSpan"] = span
result["4 BBoxView"] = view
check("4 the Aleutians use east + 360", same(fit.aleutian, [172.4, 51.4, 195, 54.1]))
check("4 the US in any order gives 144 to 296", same(fit.us_reversed, [144, -15, 296, 72]))
check("4 the whole world and empty", same(fit.world, [-180, -90, 180, 90]) && fit.empty === null)
check("4 the US has width 152 and its center is in the western hemisphere", span.us?.width === 152 && span.us.center[0] === -140 && span.empty === null)
check("4 BBoxView gives the same result for the old form and the array form", same(view.us_manifest_old, view.us_manifest_array) && same(view.us_manifest_old, { bbox: [144, -15, 296, 72] }) && same(view.east_plus_360, view.us_manifest_old))
check("4 BBoxView gives the whole world for an invalid shape", same(view.bad, { bbox: [-180, -90, 180, 90] }))

// ------------------------------------------------------------------ 5. inside a range (PointInBoxes, LonInBoxes, LonInBBox / PointInBBox of plugin-api)
const PROBES: [string, number, number][] = [["guam", 144.8, 13.4], ["adak", -176.6, 51.9], ["attu", 173.2, 52.9], ["tokyo", 139.7, 35.7], ["virgin", -64.9, 18.3], ["london", -0.1, 51.5]]
const inside = Object.fromEntries(PROBES.map(([name, lon, lat]) => [name, {
    boxes: PointInBoxes(lon, lat, US as [number, number, number, number][]),
    lon_boxes: LonInBoxes(lon, US as [number, number, number, number][]),
    old: PointInBBox(lon, lat, [144, -15, -64, 72]),
    array: PointInBBox(lon, lat, US as [number, number, number, number][]),
    lon_array: LonInBBox(lon, US as [number, number, number, number][]),
}]))
result["5 PointInBoxes"] = inside
check("5 the four forms agree", Object.values(inside).every(v => v.boxes === v.old && v.old === v.array && v.lon_boxes === v.lon_array))
check("5 Guam, Adak and Attu are in the US; Tokyo and London are outside", inside.guam.boxes && inside.adak.boxes && inside.attu.boxes && !inside.tokyo.boxes && !inside.london.boxes)

// ------------------------------------------------------------------ 6. manifest schema
const base = { id: "xx", apiVersion: 1, version: "0.1.0", name: { en_US: "X" }, license: "Apache-2.0" }
const MANIFESTS: Record<string, unknown> = {
    plain: { ...base, bbox: [122, 20, 154, 46] },
    west_gt_east: { ...base, bbox: [144, -15, -64, 72] },
    array_two: { ...base, bbox: US },
    array_one: { ...base, bbox: [[122, 20, 154, 46]] },
    view_east_plus_360: { ...base, bbox: US, recommended: { view: [170, 50, 200, 60] } },
    view_west_gt_east: { ...base, recommended: { view: [170, 50, -160, 60] } },
    bad_east_plus_360_bbox_lat: { ...base, bbox: [144, 72, 296, -15] },
    bad_array_not_split: { ...base, bbox: [[0, 0, 10, 10], [20, 0, 30, 10]] },
    bad_array_three: { ...base, bbox: [...US, [0, 0, 1, 1]] },
    bad_array_south_eq_north: { ...base, bbox: [[0, 5, 10, 5]] },
    bad_view_over_360: { ...base, recommended: { view: [-180, 0, 200, 10] } },
}
const schema = Object.fromEntries(Object.entries(MANIFESTS).map(([k, m]) => [k, PluginManifestSchema.safeParse(m).success]))
result["6 PluginManifestSchema"] = schema
check("6 valid shapes pass and invalid shapes do not", Object.entries(schema).every(([k, ok]) => ok === !k.startsWith("bad_")))

// ------------------------------------------------------------------ 7. the narrower arc in SQL (NarrowerBoxes and ShiftLonSql in DuckDB)
const { instance, connection: duck } = await OpenIngestDuckDB()
const extents = async (points: [number, number][]) => {
    const values = points.map(([x, y]) => `(${x}::DOUBLE, ${y}::DOUBLE)`).join(", ")
    const r = (await duck.runAndReadAll(`SELECT min(x) AS w, min(y) AS s, max(x) AS e, max(y) AS n,
        min(${ShiftLonSql("x")}) AS sw, max(${ShiftLonSql("x")}) AS se FROM (VALUES ${values}) t(x, y)`)).getRowObjectsJS()[0] as Record<string, number>
    return NarrowerBoxes([r.w, r.s, r.e, r.n], [r.sw, r.s, r.se, r.n])
}
const narrower = {
    japan: await extents(JAPAN),
    aleutian: await extents(ALEUTIAN),
    fiji: await extents(FIJI),
    world: await extents(WORLD),
    western_only: await extents([[-170, 0], [-160, 5]]),
    world_rect: await extents(WORLD_RECT),
    no_shifted: NarrowerBoxes([-179, 0, 179, 1]),
    plain_null: NarrowerBoxes(null, [0, 0, 1, 1]),
}
duck.closeSync()
instance.closeSync()
result["7 NarrowerBoxes"] = narrower
// Both the SQL and JS (BoxesOfPoints) choose the narrower of the two candidates cut at 0 and 180 degrees
check("7 the narrower arc in DuckDB matches BoxesOfPoints", (["japan", "aleutian", "fiji", "world", "world_rect"] as const).every(k => same(narrower[k], ofPoints[k])))
check("7 the western hemisphere alone is one box", same(narrower.western_only, [[-170, 0, -160, 5]]))
check("7 without a shifted box the original box is used; without the original, null", same(narrower.no_shifted, [[-179, 0, 179, 1]]) && narrower.plain_null === null)

// ------------------------------------------------------------------ 8. map.default_view.bbox of app.yaml (ParseMapView)
const mapView = {
    japan: ParseMapView({ bbox: [122, 20, 154, 46] }),
    west_gt_east: ParseMapView({ bbox: [170, 50, -160, 60] }),
    east_plus_360: ParseMapView({ bbox: [170, 50, 200, 60] }),
    center: ParseMapView({ center: [139.7, 35.7], zoom: 9 }),
    bad_lat: ParseMapView({ bbox: [0, 10, 1, 0] }),
    bad_zero_width: ParseMapView({ bbox: [10, 0, 10, 1] }),
    bad_over_360: ParseMapView({ bbox: [-180, 0, 200, 10] }),
    bad_east_over_540: ParseMapView({ bbox: [170, 0, 600, 10] }),
}
result["8 ParseMapView"] = mapView
check("8 a crossing range is one frame with east + 360 in both forms", same(mapView.west_gt_east, { bbox: [170, 50, 200, 60] }) && same(mapView.east_plus_360, mapView.west_gt_east))
check("8 a non-crossing range and a center stay as they are", same(mapView.japan, { bbox: [122, 20, 154, 46] }) && same(mapView.center, { center: [139.7, 35.7], zoom: 9 }))
check("8 invalid shapes give null", Object.entries(mapView).every(([k, v]) => (v === null) === k.startsWith("bad_")))

// ------------------------------------------------------------------ 9. tile grid (CountTiles and TileRangeAt of tile_grid, and EnumerateTiles of tile-server)
const ALEUTIAN_BOXES = SplitBBox([172, 51, -165, 55])!
const enumerate = async (boxes: LonLatBoxes, minZoom: number, maxZoom: number, hasData?: (t: { z: number, x: number, y: number }[]) => Promise<boolean[]>) => {
    const out: string[] = []
    let skipped = 0
    for await (const t of EnumerateTiles(boxes, minZoom, maxZoom, hasData, n => { skipped += n })) { out.push(`${t.z}/${t.x}/${t.y}`) }
    return { tiles: out, skipped }
}
const east = await enumerate([ALEUTIAN_BOXES[0]], 0, 8)
const west = await enumerate([ALEUTIAN_BOXES[1]], 0, 8)
const both = await enumerate(ALEUTIAN_BOXES, 0, 8)
// Only the westernmost column (x = 0) has rows
const westOnly = await enumerate(ALEUTIAN_BOXES, 0, 8, async ts => ts.map(t => t.x < 2 ** t.z / 2))
const tileGrid = {
    range_z0: TileRangeAt(ALEUTIAN_BOXES, 0),
    range_z3: TileRangeAt(ALEUTIAN_BOXES, 3),
    range_z8: TileRangeAt(ALEUTIAN_BOXES, 8),
    japan_z8: TileRangeAt([[122, 20, 154, 46]], 8),
    count_0_8: CountTiles(ALEUTIAN_BOXES, 0, 8),
    count_world_band_0_8: CountTiles([[-180, 51, 180, 55]], 0, 8),
    count_empty: CountTiles([], 0, 8),
    enumerated: both.tiles.length,
    west_only: { tiles: westOnly.tiles.length, skipped: westOnly.skipped },
}
result["9 tile grid"] = tileGrid
check("9 z0 is one tile (two boxes do not count the same tile twice)", same(tileGrid.range_z0.xs, [[0, 0]]) && CountTiles(ALEUTIAN_BOXES, 0, 0) === 1)
check("9 a high zoom has the easternmost and westernmost columns", tileGrid.range_z8.xs.length === 2 && tileGrid.range_z8.xs[0][0] === 0 && tileGrid.range_z8.xs[1][1] === 255)
check("9 a crossing range has far fewer tiles than a world-wide band", tileGrid.count_0_8 * 10 < tileGrid.count_world_band_0_8)
check("9 the enumerated count equals CountTiles and there are no duplicates", both.tiles.length === tileGrid.count_0_8 && new Set(both.tiles).size === both.tiles.length)
check("9 the enumeration equals the union of the east box and the west box", same([...both.tiles].sort(), [...new Set([...east.tiles, ...west.tiles])].sort()))
check("9 adding the skipped count of the side without rows gives CountTiles", westOnly.tiles.length + westOnly.skipped === tileGrid.count_0_8 && westOnly.tiles.every(t => Number(t.split("/")[1]) < 2 ** Number(t.split("/")[0]) / 2))
check("9 without boxes the count is 0 and nothing is emitted", tileGrid.count_empty === 0 && (await enumerate([], 0, 3)).tiles.length === 0)

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures)
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
