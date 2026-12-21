// Golden test that the core endpoints are not Japan-centric when there are multiple regions or packs shaped unlike Japan (no DB).
// Does not use the packs in the build; re-creates the registry with 2 synthetic packs (aa, like us; bb, like jp):
// - bbox crossing the antimeridian (west > east, RFC 7946 section 5.2): manifest validation, SRID scoring range, lon/lat column guess, initial map view
// - Points for an SRID candidate are counted within the candidate's area of use (SridEntry.bbox) or the range of the pack that owns the table (points falling in another region's range are not counted)
// - Datum variants (datumVariants) only come from packs whose range contains the point
// - An SRID that a pack hint decided from a name (ESRI .prj) is treated the same as the EPSG number
// - Division (state) names are matched at word boundaries (Kansas inside Arkansas and Virginia inside West Virginia are not picked up)
//
//   cd api && npx tsx test/golden/regions.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { compareGolden } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "regions.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

const registry = await import("kazamap-shared/plugin/registry")
const srid = await import("kazamap-shared/ingest/srid")
const { GuessGeometry } = await import("kazamap-shared/ingest/geometry_guess")
const { ResolveMapSettings } = await import("../../src/service/system")
const { OpenIngestDuckDB } = await import("../../src/manager/ingest/duckdb")

const label = (s: string) => ({ en_US: s })
// aa: shaped like the US (range crossing the antimeridian, projected CRS with area of use, hint deciding SRID from an ESRI name, Latin-letter states)
const aa = {
    manifest: {
        id: "aa", apiVersion: 1, version: "0.0.1", name: label("AA"), license: "Apache-2.0",
        bbox: [144, -15, -64, 72], recommended: { view: [-125, 24, -66.9, 49.5] },
    },
    pack: {
        srid: {
            srids: [
                { srid: 4269, kind: "geographic", datum: "aa_nad83", zone: null, label: label("NAD83") },
                // California zone 3 (ftUS, m). The area of use is the EPSG area of use
                { srid: 2227, kind: "plane", datum: "aa_nad83", zone: 403, label: label("CA3 ftUS"), bbox: [-123.02, 36.73, -117.83, 38.71] },
                { srid: 26943, kind: "plane", datum: "aa_nad83", zone: 403, label: label("CA3 m"), bbox: [-123.02, 36.73, -117.83, 38.71] },
                // Arizona Central (ft)
                { srid: 2223, kind: "plane", datum: "aa_nad83", zone: 202, label: label("AZ C ft"), bbox: [-113.35, 31.33, -110.44, 37.01] },
            ],
            candidates: [{ srid: 2227, swap: false }, { srid: 26943, swap: false }, { srid: 2223, swap: false }],
            datumVariants: { 4326: [4269] },
            datums: [{ id: "aa_nad83", label: label("NAD83"), factor: 0.99, wgs84Equivalent: true }],
            subdivisions: { label: label("state"), names: ["Kansas", "Arkansas", "Virginia", "West Virginia", "California"], zones: { 403: ["California"] } },
            hints: (s: string) => ({
                srids: /NAD_1983_StatePlane_California_III_FIPS_0403_Feet/.test(s) ? [2227] : [],
                zones: /FIPS_0403/.test(s) ? [403] : [],
                datum: /North_American_1983|NAD_1983/.test(s) ? "aa_nad83" : null,
            }),
        },
    },
}
// bb: shaped like Japan (range does not cross the antimeridian, Plane Rectangular CRS without area of use, another datum)
const bb = {
    manifest: { id: "bb", apiVersion: 1, version: "0.0.1", name: label("BB"), license: "Apache-2.0", bbox: [122, 20, 154, 46] },
    pack: {
        srid: {
            srids: [
                { srid: 6668, kind: "geographic", datum: "bb_jgd2011", zone: null, label: label("JGD2011") },
                { srid: 6677, kind: "plane", datum: "bb_jgd2011", zone: 9, label: label("JGD2011 IX") },
            ],
            candidates: [{ srid: 6677, swap: false }, { srid: 6677, swap: true }],
            datumVariants: { 4326: [6668] },
            datums: [{ id: "bb_jgd2011", label: label("JGD2011"), factor: 0.99, wgs84Equivalent: true }],
        },
    },
}

// ------------------------------------------------------------------ 1. loading (accepts a bbox crossing the antimeridian)

const loaded = registry.UsePluginModules([aa, bb] as never)
result["1 loading"] = { packs: loaded.packs.map(p => p.manifest.id), failures: loaded.failures, bboxes: registry.RegionBBoxes() }
check("1: both packs load (the antimeridian bbox is valid)", loaded.packs.length === 2)
const bad = registry.LoadPacks([{ ...aa, manifest: { ...aa.manifest, bbox: [144, 72, -64, -15] } }] as never)
result["1 bbox with south and north reversed"] = bad.failures
check("1: south > north is rejected", bad.failures.length === 1)
// A range written as an array of boxes becomes 2 boxes, equal to one box with west > east
const arrayBBox = registry.LoadPacks([{ ...aa, manifest: { ...aa.manifest, bbox: [[144, -15, 180, 72], [-180, -15, -64, 72]] } }] as never)
check("1: the bbox as an array of boxes loads", arrayBBox.packs.length === 1 && arrayBBox.failures.length === 0
    && JSON.stringify(registry.RegionBBoxes()[0]) === JSON.stringify([[144, -15, 180, 72], [-180, -15, -64, 72]]))
registry.UsePluginModules([aa, bb] as never)

// ------------------------------------------------------------------ 2. hints

const hintTexts = [
    'PROJCS["NAD_1983_StatePlane_California_III_FIPS_0403_Feet",GEOGCS["GCS_North_American_1983"]]',
    "arkansas_roads.csv",
    "west_virginia_wells.csv",
    "Kansas-and-Virginia.csv",
    "CALIFORNIA parcels",
    "Californian.csv",
]
const hints = Object.fromEntries(hintTexts.map(t => [t, srid.SridHintsFromText(t)]))
result["2 hints"] = hints
check("2: pack srids from an ESRI .prj name", hints[hintTexts[0]].srids.includes(2227))
check("2: Arkansas is not Kansas", JSON.stringify(hints["arkansas_roads.csv"].subdivisions) === JSON.stringify(["Arkansas"]))
check("2: West Virginia is not Virginia", JSON.stringify(hints["west_virginia_wells.csv"].subdivisions) === JSON.stringify(["West Virginia"]))
check("2: Kansas and Virginia", JSON.stringify(hints["Kansas-and-Virginia.csv"].subdivisions) === JSON.stringify(["Kansas", "Virginia"]))
check("2: case-insensitive, canonical name", JSON.stringify(hints["CALIFORNIA parcels"].subdivisions) === JSON.stringify(["California"]))
check("2: not inside a longer word", hints["Californian.csv"].subdivisions.length === 0)

// ------------------------------------------------------------------ 3. SRID scoring (DuckDB)

const { instance, connection: duck } = await OpenIngestDuckDB()
await duck.run("LOAD spatial")
const rank = async (name: string, pts: [number, number][], hintText: string, extra: { nearby?: number[][][] } = {}) => {
    await duck.run(`CREATE OR REPLACE TEMP TABLE pts AS SELECT * FROM (VALUES ${pts.map(([x, y]) => `(${x}::DOUBLE, ${y}::DOUBLE)`).join(",")}) AS t(x, y)`)
    const stats = new Map()
    for (const c of srid.SridCandidates()) {
        stats.set(srid.SridCandidateKey(c), srid.ToSridStats((await duck.runAndReadAll(srid.SridStatsSql("pts", c))).getRowObjectsJS()[0]))
    }
    const r = srid.ScoreSridCandidates(stats, {
        degreeValues: srid.IsDegreeValues(pts.map(([x, y]) => ({ x, y }))), subdivisions: new Map(), hints: srid.SridHintsFromText(hintText), namedLonLat: false,
        ...extra as never,
    })
    const out = { ambiguous: r.ambiguous, ranked: r.ranked.map(c => ({
        key: srid.SridCandidateKey(c), score: Number(c.score.toFixed(4)), inRegion: Number(c.inRegion.toFixed(4)), variantOf: c.variantOf,
        ...(name.includes("antimeridian") || name.includes("Aleutian") ? { bbox: c.bbox?.map(b => b.map(v => Number(v.toFixed(4)))) ?? null, reasons: c.reasons.map(x => x.kind) } : {}),
    })) }
    result[`3 scoring ${name}`] = out
    return out.ranked
}
const grid = (x0: number, y0: number, step: number): [number, number][] =>
    Array.from({ length: 25 }, (_v, i) => [x0 + (i % 5) * step, y0 + Math.floor(i / 5) * step])

// Values of CA zone 3 (ftUS) near San Francisco: read as the Plane Rectangular CRS of bb they fall in aa's range (the Pacific) but not in bb's range, so they are not counted.
// Read as m they are outside the area of use of zone 3. Read as Arizona Central they are outside Arizona
const sf = await rank("CA3 ftUS (no hint)", grid(6011000, 2115000, 1000), "")
check("3: CA3 ftUS is the only candidate", sf.length === 1 && sf[0].key === "2227")
const sfPrj = await rank("CA3 ftUS (.prj)", grid(6011000, 2115000, 1000), 'PROJCS["NAD_1983_StatePlane_California_III_FIPS_0403_Feet"]')
check("3: .prj name decides (not ambiguous)", sfPrj[0]?.key === "2227" && result["3 scoring CA3 ftUS (.prj)"] !== undefined
    && (result["3 scoring CA3 ftUS (.prj)"] as { ambiguous: boolean }).ambiguous === false)
// Lon/lat of Los Angeles: the only datum variant is aa's NAD83 (bb's JGD2011 is not listed)
const la = await rank("LA lon/lat", grid(-118.3, 34.0, 0.01), "")
check("3: LA lon/lat has the NAD83 variant only", la.some(c => c.key === "4269") && !la.some(c => c.key === "6668"))
// Tokyo zone 9: bb's candidates remain, and the datum variants are bb's
const tokyo = await rank("Tokyo zone 9", grid(-35000, -5000, 100), "")
check("3: Tokyo plane IX ranks first", tokyo[0]?.key === "6677" || tokyo[0]?.key === "6677:swap")
check("3: no aa candidates for Tokyo", !tokyo.some(c => ["2227", "26943", "2223"].includes(c.key)))
// Lon/lat near the antimeridian (Aleutian Islands): inside aa's range
const aleutian = await rank("Aleutian lon/lat", [[178.5, 51.8], [179.9, 51.9], [-179.5, 51.7], [-178.0, 51.8], [-176.6, 51.9]], "")
check("3: points across the antimeridian are in the region", (aleutian.find(c => c.key === "4326")?.inRegion ?? 0) === 1)
// The point extent is 2 boxes along the narrower longitude arc (the narrower of DuckDB min/max and min/max with shifted longitudes)
check("3: the bbox of points across the antimeridian is two boxes", JSON.stringify((aleutian.find(c => c.key === "4326") as { bbox?: unknown })?.bbox)
    === JSON.stringify([[178.5, 51.7, 180, 51.9], [-180, 51.7, -176.6, 51.9]]))
// Near even when another file's range is across the antimeridian (-180 to -179.8)
const nearAcross = await rank("Aleutian east side only (another file is across the antimeridian)", [[179.5, 51.8], [179.7, 51.9], [179.9, 51.7]], "", { nearby: [[[-180, 51.5, -179.8, 52]]] })
check("3: a file across the antimeridian is near", (nearAcross.find(c => c.key === "4326") as { reasons?: string[] })?.reasons?.includes("near_others") === true)
instance.closeSync()

// ------------------------------------------------------------------ 4. lon/lat column guess (range)

const col = (name: string, values: string[]) => ({ name, duckType: "DOUBLE", values })
const guess = GuessGeometry([
    col("a", ["178.5", "179.9", "-179.5", "-178.0", "-176.6"]),
    col("b", ["51.8", "51.9", "51.7", "51.8", "51.9"]),
] as never)
result["4 guess (antimeridian)"] = guess
check("4: lon/lat columns guessed across the antimeridian", guess?.type === "xy" && guess.x === "a" && guess.y === "b")

// ------------------------------------------------------------------ 5. initial map view

const views = {
    aa: ResolveMapSettings({ regions: ["aa"] } as never).default_view,
    bb: ResolveMapSettings({ regions: ["bb"] } as never).default_view,
    // Not decided with multiple regions (the user picks the main region in My account)
    aa_bb: ResolveMapSettings({ regions: ["aa", "bb"] } as never).default_view,
    // No recommended view, and a bbox crossing the antimeridian (east +360)
    aa_no_view: (() => {
        registry.UsePluginModules([{ ...aa, manifest: { ...aa.manifest, recommended: {} } }] as never)
        return ResolveMapSettings({ regions: ["aa"] } as never).default_view
    })(),
}
result["5 initial view"] = views
check("5: recommended.view wins", JSON.stringify(views.aa) === JSON.stringify({ bbox: [-125, 24, -66.9, 49.5] }))
check("5: two regions give no default view (the user picks the main region)", views.aa_bb === null)
check("5: antimeridian bbox becomes east + 360", JSON.stringify(views.aa_no_view) === JSON.stringify({ bbox: [144, -15, 296, 72] }))

compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[FAIL]", failures.join("\n"))
    process.exit(1)
}
console.info("[OK] regions")
