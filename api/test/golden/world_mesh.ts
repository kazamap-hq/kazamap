// Golden test for world grid square codes (shared/plugin/global/world_mesh.ts). Runs with or without packs (golden:common). Does not use the DB.
//
// - Answers (the institute's published examples have no answer codes):
//   (1) "20" + the range of Japan's regional grid square codes (that it matches the range of jp.mesh is checked by world_mesh_jp.ts in the Japan pack's repository)
//   (2) examples computed by hand from the definition's formulas (Sydney, New York, the equator, around longitude 100 degrees, the south-west edge)
// - The JS version and the DuckDB macro give the same results: code -> range, point -> code (random points at all 6 levels), enumerating codes for a range
// - A point falls inside its own grid square, and boundary values match the neighboring square (over ranges crossing the equator, the prime meridian and longitude 100 degrees)
// - Values that are not codes (digits, numeric range) and column guessing
// - Import: geometry guessing, Plan aliases, CSV code columns (text and numeric) -> 4326 polygons
// - Splitting geometry (split): polygons crossing a square boundary, holes, MultiPolygon, lines, points, the vertex limit, the antimeridian, broken polygons, plane rectangular coordinate systems.
//   ST_Union of the split rows restores the original shape; Plan validation
//
//   cd api && npx tsx test/golden/world_mesh.ts

import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "world_mesh.golden.json")

const { WORLD_MESH, WorldMeshBounds, WorldMeshCode, WorldMeshCodesInBBox, WorldMeshCountInBBox, WORLD_MESH_LEVELS } =
    await import("kazamap-shared/plugin/global/world_mesh")
const { GridOf, Grids } = await import("kazamap-shared/plugin/registry")
const { ApplySqlTemplate } = await import("kazamap-shared/plugin/types")
const { OpenIngestDuckDB } = await import("../../src/manager/ingest/duckdb")
const { IngestMacrosSql } = await import("kazamap-shared/ingest/duckdb_types")
const { GuessGeometry } = await import("kazamap-shared/ingest/geometry_guess")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { ReadSource } = await import("../../src/manager/ingest/read")
const { SplitMetaOf } = await import("../../src/manager/ingest/split")

type Level = 1 | 2 | 3 | 4 | 5 | 6
type Bounds = { minX: number, minY: number, maxX: number, maxY: number }

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}
const round = (v: number) => Math.round(v * 1e9) / 1e9
const roundBounds = (b: Bounds | null) => b && { minX: round(b.minX), minY: round(b.minY), maxX: round(b.maxX), maxY: round(b.maxY) }
const sameBounds = (a: Bounds | null, b: Bounds | null, eps = 1e-12) =>
    a === null || b === null ? a === b : (["minX", "minY", "maxX", "maxY"] as const).every(k => Math.abs(a[k] - b[k]) <= eps)

const { instance, connection: duck } = await OpenIngestDuckDB()
for (const sql of IngestMacrosSql()) { await duck.run(sql) }
const lit = (s: string) => `'${s.replaceAll("'", "''")}'`
const rows = async (sql: string) => (await duck.runAndReadAll(sql)).getRowObjectsJS() as Record<string, unknown>[]
const sqlBounds = async (values: string[]): Promise<(Bounds | null)[]> => {
    if (!values.length) { return [] }
    const r = await rows(`SELECT ST_XMin(g) AS minX, ST_YMin(g) AS minY, ST_XMax(g) AS maxX, ST_YMax(g) AS maxY
        FROM (SELECT n, ${ApplySqlTemplate(WORLD_MESH.sql, "v")} AS g FROM (VALUES ${values.map((v, i) => `(${i}, ${lit(v)})`).join(", ")}) t(n, v)) ORDER BY n`)
    return r.map(x => x.minX === null ? null : { minX: x.minX as number, minY: x.minY as number, maxX: x.maxX as number, maxY: x.maxY as number })
}
const sqlCodes = async (points: [number, number, Level][]): Promise<(string | null)[]> => {
    if (!points.length) { return [] }
    const r = await rows(`SELECT kz_global_wm_code_at(x, y, lv) AS c
        FROM (VALUES ${points.map(([x, y, lv], i) => `(${i}, ${x}::DOUBLE, ${y}::DOUBLE, ${lv})`).join(", ")}) t(n, x, y, lv) ORDER BY n`)
    return r.map(x => x.c as string | null)
}

// ------------------------------------------------------------------ 1. Registration

const grid = GridOf("world_mesh")
result["1 registry"] = { id: grid?.id ?? null, in_grids: Grids().some(g => g.id === "global.world_mesh"), srid: grid?.srid ?? null }
check("1 found by the alias world_mesh", grid?.id === "global.world_mesh")
check("1 the region pack grid comes first", Grids().at(-1)?.id === "global.world_mesh")

// ------------------------------------------------------------------ 2. Japan: "20" + regional grid square (matching jp.mesh's range is checked in the pack's world_mesh_jp.ts)

const JP_CODES = ["5339", "533945", "53394511", "533945111", "5339451114", "53394511142", "6841", "3036", "362412", "3927", "45412736"]
// Japan's 4 digits (1st), 6 digits (2nd), 8 digits (3rd) and 9-11 digits (1/2 to 1/8) are 6, 8, 10, 11, 12 and 13 digits of the world grid square.
const jpPairs = JP_CODES.map(c => ({ jp: c, world: `20${c}`, worldBounds: WorldMeshBounds(`20${c}`) }))
result["2 Japan (20 + regional mesh)"] = jpPairs.map(p => ({ jp: p.jp, world: p.world, level: p.worldBounds?.level ?? null, bounds: roundBounds(p.worldBounds) }))
// Reverse: the point at the square's center -> the world grid square code is 20 + Japan's code.
for (const p of jpPairs) {
    const b = p.worldBounds!
    const lv = WORLD_MESH_LEVELS.find(l => l.digits === p.world.length)!.level
    check(`2 center of ${p.jp} -> ${p.world}`, WorldMeshCode((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, lv) === p.world)
}

// ------------------------------------------------------------------ 3. Hand-computed examples (from the definition's formulas)

// Longitude, latitude, level -> code, range (degrees).
const HAND: { name: string, lon: number, lat: number, level: Level, code: string, bounds: Bounds }[] = [
    // Sydney: southern hemisphere, east longitude, 100 or more -> o = 4 + 0 + 1 + 1 = 6. |latitude| 33.8688 -> p = 50, 2nd q = 6, 3rd r = 4; longitude 151.2093 -> u = 51, v = 1, w = 6
    { name: "Sydney (south, east, 100 or more)", lon: 151.2093, lat: -33.8688, level: 3, code: "6050516146", bounds: { minX: 151.2, minY: -33.875, maxX: 151.2125, maxY: -33.8666666667 } },
    // New York: northern hemisphere, west longitude, under 100 -> o = 0 + 2 + 0 + 1 = 3. Latitude 40.7128 -> p = 61, q = 0, r = 5; |longitude| 74.006 -> u = 74, v = 0, w = 0
    { name: "New York (north, west, under 100)", lon: -74.006, lat: 40.7128, level: 3, code: "3061740050", bounds: { minX: -74.0125, minY: 40.7083333333, maxX: -74, maxY: 40.7166666667 } },
    // Exactly on the equator is the northern hemisphere (x = 0); exactly longitude 0 is east (y = 0).
    { name: "latitude 0, longitude 0", lon: 0, lat: 0, level: 1, code: "100000", bounds: { minX: 0, minY: 0, maxX: 1, maxY: 0.6666666667 } },
    // An absolute longitude of exactly 100 is z = 1 (u = 0); just before it, z = 0 (u = 99).
    { name: "longitude exactly 100", lon: 100, lat: 35, level: 1, code: "205200", bounds: { minX: 100, minY: 34.6666666667, maxX: 101, maxY: 35.3333333333 } },
    { name: "just before longitude 100", lon: 99.9999, lat: 35, level: 1, code: "105299", bounds: { minX: 99, minY: 34.6666666667, maxX: 100, maxY: 35.3333333333 } },
    // South-west, 100 or more: o = 4 + 2 + 1 + 1 = 8. |latitude| 10 -> p = 15, |longitude| 100 -> u = 0.
    { name: "south, west, longitude -100", lon: -100, lat: -10, level: 1, code: "801500", bounds: { minX: -101, minY: -10.6666666667, maxX: -100, maxY: -10 } },
    // Halves in the southern hemisphere: the side farther from the equator (south) and from the meridian (east) is 4. |Latitude| 0.005 (18 seconds) and longitude 0.01 (36 seconds) are inside a 3rd-level square (30 x 45 seconds), and both are on the far side of the half (15 and 22.5 seconds).
    { name: "1/2 in the southern hemisphere (the far side is 3 and 4)", lon: 0.01, lat: -0.005, level: 4, code: "50000000004", bounds: { minX: 0.00625, minY: -0.0083333333, maxX: 0.0125, maxY: -0.0041666667 } },
    // The pole and exactly longitude 180 belong to the square before (p = 134; z = 1 with u = 79).
    { name: "north pole, longitude 180", lon: 180, lat: 90, level: 1, code: "213479", bounds: { minX: 179, minY: 89.3333333333, maxX: 180, maxY: 90 } },
]
result["3 hand-calculated examples"] = HAND.map(h => {
    const code = WorldMeshCode(h.lon, h.lat, h.level)
    const bounds = code === null ? null : WorldMeshBounds(code)
    check(`3 ${h.name}: code ${h.code}`, code === h.code)
    check(`3 ${h.name}: bounds`, sameBounds(bounds, h.bounds, 1e-9))
    check(`3 ${h.name}: the point is inside the bounds`, bounds !== null && h.lon >= bounds.minX && h.lon <= bounds.maxX && h.lat >= bounds.minY && h.lat <= bounds.maxY)
    return { name: h.name, lon: h.lon, lat: h.lat, level: h.level, code, bounds: roundBounds(bounds) }
})

// ------------------------------------------------------------------ 4. Values that are not codes

const INVALID = ["", "abcd", "5339", "20533", "2053394", "913500", "213500", "213480", "113599", "20533980", "205339458", "205339451105", "20533945111111", "２０-５３３９-４５", "205339　4611"]
const READABLE = 2
const invalidJs = INVALID.map(v => WorldMeshBounds(v))
const invalidSql = await sqlBounds(INVALID)
result["4 values that are not codes"] = INVALID.map((v, i) => ({ value: v, bounds: roundBounds(invalidJs[i]) }))
INVALID.forEach((v, i) => check(`4 JS and SQL agree (${v})`, sameBounds(invalidJs[i], invalidSql[i])))
// Full-width characters and separators (including full-width spaces; RE2's \s is ASCII only) are read (same as jp.mesh). Anything else is null.
check("4 full-width characters and separators are read", invalidJs.slice(-READABLE).every(b => b !== null))
check("4 all others are null", invalidJs.slice(0, -READABLE).every(b => b === null))

// ------------------------------------------------------------------ 5. JS and SQL: random point -> code -> range (6 levels, worldwide)

// A linear congruential generator (keeps the golden the same every run).
let seed = 20261019
const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }
const points: [number, number, Level][] = []
for (let i = 0; i < 600; i++) { points.push([rand() * 360 - 180, rand() * 180 - 90, (i % 6 + 1) as Level]) }
// Exact boundaries (integer degrees, 0, 100, multiples of the square boundary) are mixed in.
for (const [x, y] of [[0, 0], [-0.0, -0.0], [100, 0], [-100, 0], [139.75, 35.6666666666666667], [-139.75, -35.6666666666666667], [180, -90], [-180, 90], [12.5, -7.5]]) {
    for (const lv of [1, 2, 3, 4, 5, 6] as Level[]) { points.push([x, y, lv]) }
}
const jsCodes = points.map(([x, y, lv]) => WorldMeshCode(x, y, lv))
const duckCodes = await sqlCodes(points)
const codeMismatch = points.flatMap((p, i) => jsCodes[i] === duckCodes[i] ? [] : [{ point: p, js: jsCodes[i], sql: duckCodes[i] }])
check("5 point -> code: JS and SQL agree", codeMismatch.length === 0)
const jsBounds = jsCodes.map(c => c === null ? null : WorldMeshBounds(c))
const duckBounds = await sqlBounds(jsCodes.map(c => c ?? ""))
const boundsMismatch = jsCodes.flatMap((c, i) => sameBounds(jsBounds[i], duckBounds[i]) ? [] : [{ code: c, js: jsBounds[i], sql: duckBounds[i] }])
check("5 code -> bounds: JS and SQL agree", boundsMismatch.length === 0)
const outside = points.flatMap(([x, y], i) => {
    const b = jsBounds[i]
    return b && x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY ? [] : [{ point: points[i], code: jsCodes[i], bounds: b }]
})
check("5 a point falls in its own mesh", outside.length === 0)
check("5 the level matches the number of digits", jsCodes.every((c, i) => c !== null && c.length === WORLD_MESH_LEVELS[points[i][2] - 1].digits))
result["5 JS and SQL"] = {
    points: points.length, code_mismatch: codeMismatch.slice(0, 5), bounds_mismatch: boundsMismatch.slice(0, 5), outside: outside.slice(0, 5),
    // Results of the first 12 points (6 levels x 2).
    samples: points.slice(0, 12).map((p, i) => ({ lon: round(p[0]), lat: round(p[1]), level: p[2], code: jsCodes[i], bounds: roundBounds(jsBounds[i]) })),
    edges: points.slice(600).map((p, i) => ({ lon: p[0], lat: p[1], level: p[2], code: jsCodes[600 + i] })),
}

// ------------------------------------------------------------------ 6. Range -> enumerating codes; boundaries match the neighboring square

// Ranges crossing the equator, the prime meridian and longitude +-100 degrees.
const BBOXES: { bbox: [number, number, number, number], level: Level }[] = [
    { bbox: [-0.3, -0.2, 0.3, 0.2], level: 2 },
    { bbox: [99.8, -0.1, 100.2, 0.1], level: 2 },
    { bbox: [-100.02, 35.99, -99.98, 36.01], level: 3 },
    { bbox: [-0.004, -0.003, 0.004, 0.003], level: 6 },
    { bbox: [139.7, 35.6, 139.8, 35.7], level: 1 },
    { bbox: [179.5, 89.5, 180, 90], level: 1 },
]
const enumerated = []
for (const { bbox, level } of BBOXES) {
    const js = WorldMeshCodesInBBox(bbox, level)!
    const sql = (await rows(`SELECT code FROM kz_global_wm_cells(${bbox.join(", ")}, ${level})`)).map(r => r.code as string)
    const count = WorldMeshCountInBBox(bbox, level)
    const label = `${bbox.join(",")} level ${level}`
    check(`6 enumeration: JS and SQL agree (${label})`, JSON.stringify(js) === JSON.stringify(sql))
    check(`6 expected count equals enumerated count (${label})`, count === js.length)
    check(`6 no duplicates (${label})`, new Set(js).size === js.length)
    const cells = js.map(c => ({ c, b: WorldMeshBounds(c)! }))
    // The squares cover the range (no gaps): the sum of the squares' areas equals the area of their outer frame.
    const outer = { minX: Math.min(...cells.map(x => x.b.minX)), minY: Math.min(...cells.map(x => x.b.minY)), maxX: Math.max(...cells.map(x => x.b.maxX)), maxY: Math.max(...cells.map(x => x.b.maxY)) }
    const area = cells.reduce((s, x) => s + (x.b.maxX - x.b.minX) * (x.b.maxY - x.b.minY), 0)
    check(`6 no gaps or overlaps (${label})`, Math.abs(area - (outer.maxX - outer.minX) * (outer.maxY - outer.minY)) < 1e-12)
    check(`6 covers the range (${label})`, outer.minX <= bbox[0] && outer.minY <= bbox[1] && outer.maxX >= bbox[2] && outer.maxY >= bbox[3])
    // Boundary values match the east and north neighbors exactly (compared with ===).
    const byKey = new Map(cells.map(x => [`${x.b.minX},${x.b.minY}`, x]))
    let neighbors = 0
    for (const x of cells) {
        const east = byKey.get(`${x.b.maxX},${x.b.minY}`)
        const north = byKey.get(`${x.b.minX},${x.b.maxY}`)
        if (east) { neighbors++; check(`6 boundary matches the east neighbor (${x.c}->${east.c})`, east.b.minX === x.b.maxX && east.b.maxY === x.b.maxY) }
        if (north) { neighbors++; check(`6 boundary matches the north neighbor (${x.c}->${north.c})`, north.b.minY === x.b.maxY && north.b.maxX === x.b.maxX) }
    }
    const nx = new Set(cells.map(x => x.b.minX)).size
    const ny = new Set(cells.map(x => x.b.minY)).size
    check(`6 the grid connects with neighbors (${label})`, neighbors === (nx - 1) * ny + nx * (ny - 1))
    enumerated.push({ bbox, level, count, codes: js.length <= 30 ? js : [...js.slice(0, 10), "…", ...js.slice(-10)], neighbors })
}
result["6 range -> codes"] = enumerated
check("6 an invalid range gives empty", WorldMeshCountInBBox([0, 1, 1, 0], 1) === 0 && WorldMeshCodesInBBox([0, 1, 1, 0], 1)!.length === 0
    && (await rows("SELECT code FROM kz_global_wm_cells(0, 1, 1, 0, 1)")).length === 0)

// A range crossing the antimeridian (west > east): the same set as the union of the east-end and west-end boxes; order runs from the west over 180 to the east; more than one lap gives the whole world.
const CROSSING: { bbox: [number, number, number, number], level: Level }[] = [
    { bbox: [179.5, 51, -179.5, 52], level: 1 },
    { bbox: [172, 51.2, -178.8, 51.4], level: 2 },
    { bbox: [180, 0, -179.9, 0.1], level: 2 },
]
const crossing = []
for (const { bbox, level } of CROSSING) {
    const js = WorldMeshCodesInBBox(bbox, level)!
    const sql = (await rows(`SELECT code FROM kz_global_wm_cells(${bbox.join(", ")}, ${level})`)).map(r => r.code as string)
    const parts = [...WorldMeshCodesInBBox([bbox[0], bbox[1], 180, bbox[3]], level)!, ...WorldMeshCodesInBBox([-180, bbox[1], bbox[2], bbox[3]], level)!]
    const label = `${bbox.join(",")} level ${level}`
    check(`6 crossing: JS and SQL agree (${label})`, JSON.stringify(js) === JSON.stringify(sql))
    check(`6 crossing: expected count equals enumerated count and no duplicates (${label})`, WorldMeshCountInBBox(bbox, level) === js.length && new Set(js).size === js.length)
    check(`6 crossing: same as the union of the east-end and west-end boxes (${label})`, JSON.stringify([...js].sort()) === JSON.stringify([...new Set(parts)].sort()))
    // Within each row, the west-end (east longitude) squares come first and the west-longitude squares past 180 come after.
    const firstRow = js.filter(c => WorldMeshBounds(c)!.minY === WorldMeshBounds(js[0])!.minY)
    check(`6 crossing: order from the west across 180 to the east (${label})`, WorldMeshBounds(firstRow[0])!.minX >= 0 && WorldMeshBounds(firstRow.at(-1)!)!.maxX <= 0)
    crossing.push({ bbox, level, count: js.length, codes: js.length <= 30 ? js : [...js.slice(0, 10), "…", ...js.slice(-10)] })
}
result["6 range crossing the antimeridian"] = crossing
const lv1Columns = 360 / WorldMeshBounds(WorldMeshCode(0.1, 0.1, 1)!)!.maxX
check("6 crossing and exceeding one full turn gives the whole world", WorldMeshCountInBBox([1, 0, 0, 0.5], 1) === lv1Columns
    && (await rows("SELECT count(*) AS n FROM kz_global_wm_cells(1, 0, 0, 0.5, 1)"))[0].n == lv1Columns)
check("6 exceeding the limit gives null", WorldMeshCodesInBBox([-180, -90, 180, 90], 3, 1000) === null)
// The number of 3rd-level squares in the whole world (more than 600 million).
result["6 count for the whole world"] = WORLD_MESH_LEVELS.map(l => ({ level: l.level, count: WorldMeshCountInBBox([-180, -90, 180, 90], l.level) }))

// ------------------------------------------------------------------ 7. Column guessing (only when the column name looks like a grid square)

const LOOKS = [
    { name: "world_mesh", values: ["2053394611", "2053394612", "3061740050"] },
    { name: "mesh_code", values: ["6050516146", "6050516147"] },
    { name: "grid_square", values: ["205339", "205340"] },
    { name: "code", values: ["2053394611", "2053394612"] },
    { name: "mesh", values: ["53394611", "53394612"] },
    { name: "mesh", values: ["2053394611", "20533946"] },
    { name: "mesh", values: ["2053394611", "abc", "2053394612"] },
    { name: "mesh", values: ["2053394611", "2053394612", "2053394613", "2053394614", "2053394615", "2053394616", "2053394617", "2053394618", "2053394619", "abc"] },
]
result["7 column guess"] = LOOKS.map(l => ({ ...l, looksLike: WORLD_MESH.looksLike(l.name, l.values) }))
check("7 matches when the column name looks like a mesh and the values fit", WORLD_MESH.looksLike("world_mesh", LOOKS[0].values) && WORLD_MESH.looksLike("grid_square", LOOKS[2].values))
check("7 does not match when the column name does not look like a mesh", !WORLD_MESH.looksLike("code", LOOKS[3].values))
check("7 the Japanese regional mesh (53394611) does not match", !WORLD_MESH.looksLike("mesh", LOOKS[4].values))

// ------------------------------------------------------------------ 8. Import (code column -> geometry; the current grid path)

// Guessing: a world grid square code does not match jp.mesh's guess (read as a Japanese code, the latitude is out of range), so the answer does not depend on whether packs are present.
const GUESSES = [
    { name: "world_mesh", duckType: "VARCHAR", values: ["2053394611", "6050516146", "3061740050"] },
    { name: "mesh", duckType: "BIGINT", values: ["20533946", "20533947"] },
    { name: "KEY_CODE", duckType: "VARCHAR", values: ["2053394611", "2053394612"] },
]
result["8 guess"] = GUESSES.map(c => ({ name: c.name, values: c.values, guess: GuessGeometry([{ name: "value", duckType: "DOUBLE", values: ["1.5"] }, c]) }))
check("8 a world grid square column is global.world_mesh", ["world_mesh", "mesh"].every(n =>
    JSON.stringify(GuessGeometry([GUESSES.find(c => c.name === n)!])) === JSON.stringify({ type: "grid", source: n, grid: "global.world_mesh" })))
check("8 not guessed when the column name does not look like a mesh", GuessGeometry([GUESSES[2]]) === null)

// Plan: the alias world_mesh is read as the current id.
const planOf = (plan: Record<string, unknown>) => ParseImportPlan({
    version: 1, kind: "table", source: { type: "upload", filename: "wm.csv" }, target: { schema: "golden_wm", table: "t" }, format: "csv", ...plan,
})
const aliasPlan = planOf({ geometry: { type: "grid", source: "world_mesh", grid: "world_mesh" } })
result["8 Plan alias"] = aliasPlan.ok ? (aliasPlan.plan as { geometry: unknown }).geometry : aliasPlan.issues.map(i => i.path.join("."))
check("8 the Plan alias world_mesh is global.world_mesh", aliasPlan.ok && (aliasPlan.plan as { geometry: { grid: string } }).geometry.grid === "global.world_mesh")

// Reading: a CSV code column (text and numeric) -> 4326 polygons. Values that are not codes and blanks give no geometry.
const workDir = mkdtempSync(path.join(tmpdir(), "golden-wm-"))
const csv = path.join(workDir, "wm.csv")
const CSV_CODES = ["2053394611", "6050516146", "3061740050", "205339　4611", "801500", "abc", "", "2053394611999"]
writeFileSync(csv, ["world_mesh,value", ...CSV_CODES.map((c, i) => `${c},${i}`)].join("\n") + "\n")
const numCsv = path.join(workDir, "wm_num.csv")
writeFileSync(numCsv, ["mesh,value", "2053394611,1", "6050516146,2", "105299,3"].join("\n") + "\n")
const read = async (file: string, plan: Record<string, unknown>) => {
    const parsed = planOf(plan)
    if (!parsed.ok) { return { issues: parsed.issues.map(i => i.path.join(".")) } }
    const { instance: inst, connection } = await OpenIngestDuckDB({ allowedDirectories: [workDir] })
    try {
        const r = await ReadSource(connection, parsed.plan as any, file, workDir)
        const out: unknown[][] = []
        for await (const chunk of r.rows()) { out.push(...chunk as unknown[][]) }
        return { columns: r.columns, geometry: r.geometry, rows: r.rowCount, null_geometry_rows: r.nullGeometryRows, values: out }
    } finally {
        connection.closeSync()
        inst.closeSync()
    }
}
/** WKB (hex) from the read result -> range (read with DuckDB). */
const wkbBounds = async (hex: unknown): Promise<Bounds | null> => {
    if (typeof hex !== "string") { return null }
    const [b] = await rows(`SELECT ST_XMin(g) AS minX, ST_YMin(g) AS minY, ST_XMax(g) AS maxX, ST_YMax(g) AS maxY FROM (SELECT ST_GeomFromWKB(from_hex(${lit(hex)})) AS g)`)
    return b as Bounds
}
const readText = await read(csv, { geometry: { type: "grid", source: "world_mesh", grid: "global.world_mesh" }, columns: [
    { source: "world_mesh", name: "world_mesh", type: "text" }, { source: "value", name: "value", type: "integer" },
] })
const readNum = await read(numCsv, { geometry: { type: "grid", source: "mesh", grid: "world_mesh" } })
const summarize = async (r: Awaited<ReturnType<typeof read>>) => "values" in r
    ? { ...r, values: await Promise.all(r.values.map(async v => ({ code: v[0], bounds: roundBounds(await wkbBounds(v.at(-1))) }))) }
    : r
result["8 read text"] = await summarize(readText)
result["8 read number"] = await summarize(readNum)
const matchesJs = async (r: Awaited<ReturnType<typeof read>>) => "values" in r && (await Promise.all(r.values.map(async v =>
    sameBounds(await wkbBounds(v.at(-1)), WorldMeshBounds(String(v[0] ?? "")))))).every(Boolean)
check("8 text column: polygon bounds equal the JS bounds", await matchesJs(readText))
check("8 number column: polygon bounds equal the JS bounds", await matchesJs(readNum))
check("8 text column: values that are not codes and empty values have no geometry", "values" in readText && readText.null_geometry_rows === 3)
check("8 SRID is 4326 and polygon", "values" in readText && readText.geometry?.srid === 4326 && readText.geometry?.geomType === "Polygon")

// ------------------------------------------------------------------ 9. The institute's world grid square statistics

// Source: the World Grid Square Research Institute's "ASTER GDEM data product: 3rd-level grid square statistics for altitude", Monaco (MCO),
// ASTER_MCO_mesh3.tsv (https://fttsus.org/worldmesh/download/aster/). The altitude values ((c) METI, (c) NASA) are not used;
// only the grid square code and the range columns the institute computed (lat0 and long0 are the north-west, lat1 and long1 the south-east) are copied as expected values
// (the institute replied that this is fine with the source stated). The statistics are TSV, and the code column is named "#meshcode" (GADM's statistics use "meshcode"). Both match column guessing.
const WGS_TSV = [
    "#meshcode\tlat0\tlong0\tlat1\tlong1",
    "1065075304\t43.758333\t7.425\t43.75\t7.4375",
    "1065075305\t43.758333\t7.4375\t43.75\t7.45",
    "1065074393\t43.75\t7.4125\t43.741667\t7.425",
    "1065074394\t43.75\t7.425\t43.741667\t7.4375",
    "1065074395\t43.75\t7.4375\t43.741667\t7.45",
    "1065074383\t43.741667\t7.4125\t43.733333\t7.425",
    "1065074384\t43.741667\t7.425\t43.733333\t7.4375",
    "1065074373\t43.733333\t7.4125\t43.725\t7.425",
    "1065074374\t43.733333\t7.425\t43.725\t7.4375",
]
const wgsTsv = path.join(workDir, "ASTER_MCO_mesh3.tsv")
writeFileSync(wgsTsv, WGS_TSV.join("\n") + "\n")
const wgsRows = WGS_TSV.slice(1).map(l => l.split("\t"))
const wgsGuess = GuessGeometry([
    { name: "#meshcode", duckType: "BIGINT", values: wgsRows.map(r => r[0]) },
    ...["lat0", "long0", "lat1", "long1"].map((name, i) => ({ name, duckType: "DOUBLE", values: wgsRows.map(r => r[i + 1]) })),
])
const readWgs = await read(wgsTsv, { format: "tsv", geometry: { type: "grid", source: "#meshcode", grid: "global.world_mesh" } })
result["9 institute statistics"] = { guess: wgsGuess, read: await summarize(readWgs) }
check("9 the guess is the world grid square of #meshcode (range columns are not made into lon/lat points)",
    JSON.stringify(wgsGuess) === JSON.stringify({ type: "grid", source: "#meshcode", grid: "global.world_mesh" }))
// The institute's ranges are rounded to 6 decimal places.
const sameAsInstitute = (b: Bounds | null, r: string[]) => b !== null
    && Math.abs(b.maxY - +r[1]) < 1e-6 && Math.abs(b.minX - +r[2]) < 1e-6 && Math.abs(b.minY - +r[3]) < 1e-6 && Math.abs(b.maxX - +r[4]) < 1e-6
check("9 JS bounds equal the institute bounds", wgsRows.every(r => sameAsInstitute(WorldMeshBounds(r[0]), r)))
check("9 bounds of the read polygons equal the institute bounds", "values" in readWgs && readWgs.values.length === wgsRows.length
    && (await Promise.all(readWgs.values.map(async (v, i) => sameAsInstitute(await wkbBounds(v.at(-1)), wgsRows[i])))).every(Boolean))

// ------------------------------------------------------------------ 10. Splitting geometry (split)

// Split by 2nd-level squares (5 minutes of latitude x 7.5 minutes of longitude). Around Tokyo the boundaries are longitude 139.75 and 139.875, latitude 35.58333... and 35.66666...
const circle = (cx: number, cy: number, r: number, n: number) =>
    `POLYGON((${Array.from({ length: n + 1 }, (_v, i) => { const a = 2 * Math.PI * (i % n) / n; return `${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}` }).join(", ")}))`
const SPLIT_SHAPES: { name: string, wkt: string }[] = [
    { name: "box", wkt: "POLYGON((139.70 35.60, 139.90 35.60, 139.90 35.70, 139.70 35.70, 139.70 35.60))" },
    // A hole touches a square's corner (139.75, 35.66666...).
    { name: "hole", wkt: "POLYGON((139.70 35.60, 139.90 35.60, 139.90 35.70, 139.70 35.70, 139.70 35.60), (139.74 35.65, 139.76 35.65, 139.76 35.68, 139.74 35.68, 139.74 35.65))" },
    { name: "multi", wkt: "MULTIPOLYGON(((139.71 35.61, 139.72 35.61, 139.72 35.62, 139.71 35.61)), ((139.80 35.68, 139.81 35.68, 139.81 35.69, 139.80 35.68)))" },
    { name: "line", wkt: "LINESTRING(139.70 35.60, 139.90 35.70)" },
    // A line running exactly along a square's edge (longitude 139.75) belongs only to the east square (same rule as points).
    { name: "edge", wkt: "LINESTRING(139.75 35.60, 139.75 35.65)" },
    { name: "point", wkt: "POINT(139.76 35.68)" },
    // A point on a boundary goes to the side farther from the equator and the meridian.
    { name: "multipoint", wkt: "MULTIPOINT((139.71 35.61), (139.75 35.6666666667))" },
    // A polygon over the vertex limit (64). It also crosses a square boundary (latitude 35.66666...).
    { name: "circle", wkt: circle(139.8, 35.65, 0.03, 1000) },
    // Crossing the antimeridian (written past 180 degrees).
    { name: "antimeridian", wkt: "POLYGON((179.95 10.0, 180.05 10.0, 180.05 10.05, 179.95 10.05, 179.95 10.0))" },
    // Crossing the equator and the prime meridian (southern hemisphere, west longitude).
    { name: "origin", wkt: "POLYGON((-0.05 -0.05, 0.05 -0.05, 0.05 0.05, -0.05 0.05, -0.05 -0.05))" },
    // A broken polygon (a self-intersecting bow tie) goes through ST_MakeValid first.
    { name: "bowtie", wkt: "POLYGON((139.70 35.60, 139.80 35.70, 139.80 35.60, 139.70 35.70, 139.70 35.60))" },
    { name: "empty", wkt: "" },
    // A GeometryCollection mixing a broken polygon with points and lines: points and lines stay, and only the broken polygon is fixed.
    { name: "mixed", wkt: "GEOMETRYCOLLECTION(POLYGON((139.70 35.60, 139.72 35.62, 139.72 35.60, 139.70 35.62, 139.70 35.60)), POINT(139.76 35.68), LINESTRING(139.80 35.61, 139.81 35.61))" },
]
const SPLIT_MAX = 64
const splitCsv = path.join(workDir, "split.csv")
writeFileSync(splitCsv, ["name,wkt", ...SPLIT_SHAPES.map(s => `${s.name},"${s.wkt}"`)].join("\n") + "\n")
const splitPlan = (split: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    geometry: { type: "wkt", source: "wkt", srid: 4326 },
    columns: [{ source: "name", name: "name", type: "text" }],
    split,
    ...extra,
})
const readSplit = await read(splitCsv, splitPlan({ level: 2, max_vertices: SPLIT_MAX }))
// A plane rectangular coordinate system (EPSG:6677, JGD2011 zone IX) shape is converted to 4326 before cutting.
const planeCsv = path.join(workDir, "split_6677.csv")
writeFileSync(planeCsv, ["name,wkt", `plane,"POLYGON((-5000 -40000, 5000 -40000, 5000 -30000, -5000 -30000, -5000 -40000))"`].join("\n") + "\n")
const readPlane = await read(planeCsv, { ...splitPlan({ level: 2 }), geometry: { type: "wkt", source: "wkt", srid: 6677 } })

interface Piece { name: string, code: string | null, no: string, hex: string | null }
const piecesOf = (r: Awaited<ReturnType<typeof read>>): Piece[] => "values" in r
    ? r.values.map(v => ({ name: String(v[0]), code: v[1] as string | null, no: String(v[2]), hex: v[3] as string | null }))
    : []
const splitPieces = piecesOf(readSplit)
const planePieces = piecesOf(readPlane)
const pieceValues = (ps: Piece[]) => ps.filter(p => p.hex !== null).map(p => `(${lit(p.name)}, ${p.code === null ? "NULL" : lit(p.code)}, ST_GeomFromWKB(from_hex(${lit(p.hex!)})))`).join(", ")
await duck.run(`CREATE TEMP TABLE split_pieces AS SELECT * FROM (VALUES ${pieceValues([...splitPieces, ...planePieces])}) t(name, code, g)`)
// The original shape (before splitting; broken polygons through ST_MakeValid, plane rectangular systems converted to 4326; same expressions as reading).
await duck.run(`CREATE TEMP TABLE split_src AS SELECT * FROM (VALUES ${[
    ...SPLIT_SHAPES.filter(s => s.wkt).map(s => `(${lit(s.name)}, ST_GeomFromText(${lit(s.wkt)}))`),
    `('plane', ST_Transform(ST_GeomFromText('POLYGON((-5000 -40000, 5000 -40000, 5000 -30000, -5000 -30000, -5000 -40000))'), 'EPSG:6677', 'EPSG:4326', always_xy := true))`,
].join(", ")}) t(name, g)`)
await duck.run("UPDATE split_src SET g = ST_CollectionExtract(ST_MakeValid(g), 3) WHERE NOT ST_IsValid(g)")
// A shape crossing the antimeridian is shifted by -360 past 180 degrees to overlay it for comparison.
await duck.run(`UPDATE split_src SET g = ST_Union(ST_Intersection(g, ST_MakeEnvelope(-180, -90, 180, 90)), ST_Translate(ST_Intersection(g, ST_MakeEnvelope(180, -90, 540, 90)), -360, 0)) WHERE name = 'antimeridian'`)

const perShape = await rows(`
    SELECT s.name, ST_Dimension(s.g) AS dim, count(p.g) AS pieces, list(DISTINCT p.code ORDER BY p.code) AS codes,
           max(ST_NPoints(p.g)) AS max_points,
           sum(ST_Area(p.g)) AS area, ST_Area(s.g) AS src_area, sum(ST_Length(p.g)) AS length, ST_Length(s.g) AS src_length,
           sum(ST_NumGeometries(p.g)) AS parts, ST_NumGeometries(s.g) AS src_parts,
           ST_Area(ST_SymDifference(ST_Union_Agg(p.g), s.g)) AS sym_area
    FROM split_src s LEFT JOIN split_pieces p USING (name)
    GROUP BY s.name, s.g ORDER BY s.name`)
// Every shape fits inside its code's square range.
const splitOutside = await rows(`SELECT name, code FROM split_pieces WHERE NOT ST_CoveredBy(g, ST_Buffer(kz_global_wm_polygon(code), 1e-9))`)
result["10 split"] = {
    columns: "columns" in readSplit ? readSplit.columns : readSplit,
    geometry: "geometry" in readSplit ? readSplit.geometry : null,
    rows: "rows" in readSplit ? readSplit.rows : null,
    null_geometry_rows: "null_geometry_rows" in readSplit ? readSplit.null_geometry_rows : null,
    shapes: perShape.map(r => ({
        name: r.name, pieces: Number(r.pieces), codes: r.codes, max_points: Number(r.max_points),
        area: round(Number(r.area ?? 0)), length: round(Number(r.length ?? 0)), sym_area: round(Number(r.sym_area ?? 0)),
    })),
    plane: { geometry: "geometry" in readPlane ? readPlane.geometry : readPlane, pieces: planePieces.length },
}
const shape = (name: string) => perShape.find(r => r.name === name)!
check("10 added columns are world_mesh (text) and src_no (bigint)", "columns" in readSplit
    && JSON.stringify(readSplit.columns) === JSON.stringify([{ name: "name", type: "text" }, { name: "world_mesh", type: "text" }, { name: "src_no", type: "bigint" }]))
check("10 SRID is 4326", "geometry" in readSplit && readSplit.geometry?.srid === 4326 && "geometry" in readPlane && readPlane.geometry?.srid === 4326)
check("10 shapes are inside the mesh of the code", splitOutside.length === 0)
check("10 vertex count is at most the limit", perShape.every(r => Number(r.max_points) <= SPLIT_MAX))
check("10 ST_Union of the split polygons restores the original (area difference and symmetric difference)", perShape.filter(r => Number(r.dim) === 2).every(r =>
    Math.abs(Number(r.area) - Number(r.src_area)) < 1e-12 && Number(r.sym_area) < 1e-12))
check("10 the total line length equals the original", ["line", "edge"].every(n => Math.abs(Number(shape(n).length) - Number(shape(n).src_length)) < 1e-12))
check("10 a line on an edge belongs only to the east mesh", Number(shape("edge").pieces) === 1 && JSON.stringify(shape("edge").codes) === JSON.stringify(["20533936"]))
check("10 one piece per point", Number(shape("point").pieces) === 1 && Number(shape("multipoint").pieces) === 2)
check("10 a point on a boundary belongs to the north and east mesh", JSON.stringify(shape("multipoint").codes) === JSON.stringify(["20533935", "20533946"]))
check("10 a polygon crossing mesh boundaries gives 6 pieces (3 longitudes x 2 latitudes)", Number(shape("box").pieces) === 6 && (shape("box").codes as string[]).length === 6)
check("10 a hole stays in the cut polygons (area is smaller than the box by the hole)", Math.abs(Number(shape("box").area) - Number(shape("hole").area) - 0.02 * 0.03) < 1e-12)
check("10 meshes on both sides of the antimeridian", (shape("antimeridian").codes as string[]).some(c => c.startsWith("2")) && (shape("antimeridian").codes as string[]).some(c => c.startsWith("4")))
check("10 a polygon crossing the equator and the prime meridian covers 4 quadrants", new Set((shape("origin").codes as string[]).map(c => c[0])).size === 4)
check("10 a row without geometry also stays as one row", splitPieces.filter(p => p.name === "empty").length === 1 && "null_geometry_rows" in readSplit && readSplit.null_geometry_rows === 1)
check("10 src_no is the original row number (rows of the same shape share a number)", SPLIT_SHAPES.every((s, i) => splitPieces.filter(p => p.name === s.name).every(p => p.no === String(i + 1))))
check("10 points and lines of a mixed collection stay (a broken polygon is repaired)", Number(shape("mixed").pieces) === 4 && Number(shape("mixed").length) > 0 && Math.abs(Number(shape("mixed").area) - 0.0002) < 1e-12)
check("10 shapes in a plane rectangular CRS are also converted to 4326 and cut", planePieces.length > 1 && Math.abs(Number(shape("plane").sym_area)) < 1e-12)

// Plan validation
const splitIssues = (plan: Record<string, unknown>) => { const p = planOf(plan); return p.ok ? [] : p.issues.map(i => `${i.path.join(".")}:${(i as { params?: { reason?: string } }).params?.reason ?? i.message}`) }
const SPLIT_PLANS: Record<string, Record<string, unknown>> = {
    ok: splitPlan({ level: 3 }),
    no_geometry: { ...splitPlan({ level: 3 }), geometry: { type: "none" } },
    // code_join and geocode are split inside PG.
    code_join: { ...splitPlan({ level: 3 }), geometry: { type: "code_join", source: "name", code: "global.iso3166_1" } },
    append: splitPlan({ level: 3 }, { table_mode: "append", key_columns: ["name"] }),
    level_7: splitPlan({ level: 7 }),
    vertices_4: splitPlan({ level: 3, max_vertices: 4 }),
    reserved: splitPlan({ level: 3, code_column: "kz_mesh" }),
    duplicate: splitPlan({ level: 3, part_column: "name" }),
}
result["10 Plan"] = Object.fromEntries(Object.entries(SPLIT_PLANS).map(([k, p]) => [k, splitIssues(p)]))
const okPlan = planOf(SPLIT_PLANS.ok)
check("10 defaults are 256 vertices, world_mesh and src_no", okPlan.ok && JSON.stringify((okPlan.plan as { split: unknown }).split) === JSON.stringify({ level: 3, max_vertices: 256, code_column: "world_mesh", part_column: "src_no" }))
check("10 unusable combinations and names are rejected in a Plan", Object.entries(SPLIT_PLANS).every(([k, p]) => (splitIssues(p).length === 0) === ["ok", "code_join"].includes(k)))
result["10 properties.split"] = SplitMetaOf((okPlan as { plan: any }).plan)

duck.closeSync()
instance.closeSync()

if (failures.length) {
    console.error("[GOLDEN] check failed:", failures.slice(0, 50))
    process.exit(1)
}
compareGolden(GOLDEN_PATH, result)
