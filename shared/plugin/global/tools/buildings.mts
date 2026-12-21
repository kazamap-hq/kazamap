// Generates shared/plugin/global/buildings_data.ts, the list of building footprint tiles.
// The output is committed to git (builds do not fetch it). Regenerate when a new release comes out.
//
//   cd api && npx tsx ../shared/plugin/global/tools/buildings.mts
//
// Needs network access (minedbuildings.z5.web.core.windows.net and storage.googleapis.com). No npm dependencies (Node standard library only).
//
// Steps:
// 1. Microsoft GlobalMLBuildingFootprints: reads dataset-links.csv (Location, QuadKey, Url, Size). Checks that URLs follow the scenario template
//    (one release date and one part UUID overall), then lists "quadkey.part number.size (KB)" per region name.
//    A quadkey (level 9) is split by region at borders (the same quadkey is in two or more regions). Extents are computed from the quadkey, so they are not stored.
// 2. Google Open Buildings v3: lists the bucket (JSON API) for polygons_s2_level_6_gzip_no_header files (S2 level 6 cells) and sizes, and computes the
//    cell extent (lon/lat box; edges are great circles, so several points on each edge are boxed; a cell that crosses the antimeridian has west > east).
//    The level 4 files are up to 8 GB each, over the download limit, so they are not used.

import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT = path.join(HERE, "..", "buildings_data.ts")
const MS_LINKS = "https://minedbuildings.z5.web.core.windows.net/global-buildings/dataset-links.csv"
const MS_URL_RE = /^https:\/\/minedbuildings\.z5\.web\.core\.windows\.net\/global-buildings\/(\d{4}-\d{2}-\d{2})\/global-buildings\.geojsonl\/RegionName=([A-Za-z0-9][A-Za-z0-9-]*)\/quadkey=(\d{9})\/part-(\d{5})-([0-9a-f-]{36})\.c000\.csv\.gz$/
const GOOGLE_LIST = "https://storage.googleapis.com/storage/v1/b/open-buildings-data/o?prefix=v3/polygons_s2_level_6_gzip_no_header/&fields=items(name,size),nextPageToken&maxResults=1000"
const GOOGLE_NAME_RE = /^v3\/polygons_s2_level_6_gzip_no_header\/([0-9a-f]{4})_buildings\.csv\.gz$/

const retry = async <T,>(f: () => Promise<T>, times = 3): Promise<T> => {
    for (let i = 1; ; i++) {
        try { return await f() } catch (e) { if (i >= times) { throw e } }
    }
}

const getText = async (url: string): Promise<string> => retry(async () => {
    const res = await fetch(url)
    if (!res.ok) { throw new Error(`${res.status} ${url}`) }
    return res.text()
})

/** "74.7KB" -> bytes */
const bytesOf = (size: string): number => {
    const m = /^([\d.]+)(B|KB|MB|GB)$/.exec(size)
    if (!m) { throw new Error(`unexpected size: ${size}`) }
    return Math.round(Number(m[1]) * { B: 1, KB: 1e3, MB: 1e6, GB: 1e9 }[m[2] as "B"])
}

// ------------------------------------------------------------------ S2 (cell id -> vertices; same computation as S2CellId in s2geometry)

const POS_TO_IJ = [[0, 1, 3, 2], [0, 2, 3, 1], [3, 2, 0, 1], [3, 1, 0, 2]]
const POS_TO_ORIENTATION = [1, 0, 0, 3]

/** S2 token -> face, level, and (i, j) at that level */
const s2Cell = (token: string) => {
    const id = BigInt(`0x${token.padEnd(16, "0")}`)
    const face = Number(id >> 61n)
    const level = 30 - Number((id & -id).toString(2).length - 1) / 2
    let orientation = face & 1
    let i = 0
    let j = 0
    for (let k = 0; k < level; k++) {
        const pos = Number((id >> BigInt(59 - 2 * k)) & 3n)
        const ij = POS_TO_IJ[orientation][pos]
        i = (i << 1) | (ij >> 1)
        j = (j << 1) | (ij & 1)
        orientation ^= POS_TO_ORIENTATION[pos]
    }
    return { face, level, i, j }
}

/** s -> u (quadratic transform) */
const stToUv = (s: number) => s >= 0.5 ? (4 * s * s - 1) / 3 : (1 - 4 * (1 - s) * (1 - s)) / 3

/** Face and (u, v) -> lon/lat */
const faceUvToLonLat = (face: number, u: number, v: number): [number, number] => {
    const [x, y, z] = [[1, u, v], [-u, 1, v], [-u, -v, 1], [-1, -v, -u], [v, -1, -u], [v, u, -1]][face]
    return [Math.atan2(y, x) * 180 / Math.PI, Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI]
}

/** Extent of a cell (points on the edges; a straight line in (u, v) is a great circle, so an edge can be traced by points evenly spaced in (u, v)). west > east means it crosses the antimeridian. */
const s2BBox = (token: string): [number, number, number, number] => {
    const { face, level, i, j } = s2Cell(token)
    const n = 2 ** level
    const [u0, u1, v0, v1] = [stToUv(i / n), stToUv((i + 1) / n), stToUv(j / n), stToUv((j + 1) / n)]
    const STEPS = 16
    const points: [number, number][] = []
    for (let k = 0; k <= STEPS; k++) {
        const t = k / STEPS
        const u = u0 + (u1 - u0) * t
        const v = v0 + (v1 - v0) * t
        points.push(faceUvToLonLat(face, u, v0), faceUvToLonLat(face, u, v1), faceUvToLonLat(face, u0, v), faceUvToLonLat(face, u1, v))
    }
    const lats = points.map(p => p[1])
    const lons = points.map(p => p[0])
    // Longitude: take the narrower arc (for a cell that crosses, negative longitudes get +360 before comparing)
    const plain = [Math.min(...lons), Math.max(...lons)]
    const shifted = lons.map(l => l < 0 ? l + 360 : l)
    const wrapped = [Math.min(...shifted), Math.max(...shifted)]
    // Equal widths (all in the western hemisphere) can look narrower when shifted because of rounding error, so it counts as crossing only when the difference exceeds the error
    const [west, east] = plain[1] - plain[0] <= wrapped[1] - wrapped[0] + 1e-6 ? plain : [wrapped[0], wrapped[1] - 360]
    // Round the box outward (3 decimals = about 100 m)
    const down = (x: number) => Math.floor(x * 1000) / 1000
    const up = (x: number) => Math.ceil(x * 1000) / 1000
    return [down(west), Math.max(-90, down(Math.min(...lats))), up(east), Math.min(90, up(Math.max(...lats)))]
}

// ------------------------------------------------------------------ Main

const microsoft = async () => {
    const lines = (await getText(MS_LINKS)).trim().split(/\r?\n/)
    if (lines[0] !== "Location,QuadKey,Url,Size,UploadDate") { throw new Error(`unexpected header: ${lines[0]}`) }
    const releases = new Set<string>()
    const partIds = new Set<string>()
    const byRegion = new Map<string, string[]>()
    for (const line of lines.slice(1)) {
        const [location, quadkey, url, size] = line.split(",")
        const m = MS_URL_RE.exec(url)
        if (!m || m[2] !== location || m[3] !== quadkey) { throw new Error(`unexpected url: ${line}`) }
        releases.add(m[1])
        partIds.add(m[5])
        const kb = Math.max(1, Math.round(bytesOf(size) / 1000));
        (byRegion.get(location) ?? byRegion.set(location, []).get(location)!).push(`${quadkey}.${Number(m[4])}.${kb}`)
    }
    if (releases.size !== 1 || partIds.size !== 1) { throw new Error(`release or part id is not unique: ${[...releases]} ${[...partIds]}`) }
    const regions = [...byRegion.keys()].sort()
    return { release: [...releases][0], partId: [...partIds][0], tiles: regions.map(r => [r, byRegion.get(r)!.sort().join(" ")] as const), count: lines.length - 1 }
}

const google = async () => {
    const rows: [string, number, number, number, number, number][] = []
    let token: string | undefined
    do {
        const page = JSON.parse(await getText(GOOGLE_LIST + (token ? `&pageToken=${encodeURIComponent(token)}` : ""))) as { items?: { name: string, size: string }[], nextPageToken?: string }
        for (const item of page.items ?? []) {
            const m = GOOGLE_NAME_RE.exec(item.name)
            if (!m) { throw new Error(`unexpected object: ${item.name}`) }
            if (s2Cell(m[1]).level !== 6) { throw new Error(`not level 6: ${item.name}`) }
            rows.push([m[1], Number(item.size), ...s2BBox(m[1])])
        }
        token = page.nextPageToken
    } while (token)
    return rows.sort((a, b) => a[0].localeCompare(b[0]))
}

const main = async () => {
    const ms = await microsoft()
    const g = await google()
    const out = `// List of building footprint tiles. Generated (do not edit by hand).
// Built by shared/plugin/global/tools/buildings.mts from Microsoft GlobalMLBuildingFootprints dataset-links.csv and the Google Open Buildings v3 bucket listing (polygons_s2_level_6_gzip_no_header).

/** Microsoft release (date in the URL) */
export const MS_BUILDINGS_RELEASE = ${JSON.stringify(ms.release)}
/** UUID in Microsoft file names (one per release) */
export const MS_BUILDINGS_PART_ID = ${JSON.stringify(ms.partId)}

/** Microsoft: region name (RegionName in the URL) -> "quadkey (level 9).part number.size (KB)" joined by spaces (${ms.count} tiles) */
export const MS_BUILDINGS_TILES: readonly (readonly [region: string, tiles: string])[] = [
${ms.tiles.map(r => `    ${JSON.stringify(r)},`).join("\n")}
]

/** Google: [S2 level 6 token, size (bytes), west, south, east, north] (west > east means it crosses the antimeridian; ${g.length} tiles) */
export const GOOGLE_BUILDINGS_TILES: readonly (readonly [token: string, bytes: number, west: number, south: number, east: number, north: number])[] = [
${g.map(r => `    ${JSON.stringify(r)},`).join("\n")}
]
`
    writeFileSync(OUT, out)
    console.log(`microsoft ${ms.count} tiles in ${ms.tiles.length} regions, google ${g.length} tiles → ${OUT}`)
}

/** Check of the S2 computation (level 4 cell 009; values compared with the vertices of Google's tiles.geojson) */
if (process.argv.includes("--check-s2")) {
    console.log(s2BBox("009"))
} else {
    await main()
}
