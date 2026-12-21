// Golden test for the original (full-resolution) boundaries used at high zoom of the blank basemap. Re-creates the registry with a synthetic pack (the built pack is not used).
// Fetching goes through the endpoint that accepts files for closed networks (nothing is fetched from outside).
// - Groups (RegionMasterDetailGroups): from detail.scenario of the basemap layers to create, per master, level and scenario (a level array is per level; identical groups are one)
// - Per-row geometry of a level: same code of the original boundary (island features become one); union of descendants (if some descendants are missing, that part uses the master geometry = partial);
//   master geometry when absent from the subtree (filled); codes not in the master are not used
// - Sections filled with the master geometry fetch overlapping original boundaries (a code absorbed by a neighbor gets no row)
// - Current state (stale when the selected rows change with the as-of date even if the version is the same), estimated duration and progress
// - zoom 11-13 use simplified geometry, 14 the original (simplification method: coverage)
// - Values of a required scope are fetched separately per max; groups with the same scenario are fetched once
// - Not re-fetched when the version is the same; force re-fetches; groups no longer used are removed; missing_file when supplied files are insufficient; master_not_loaded when the master is not mirrored
//
//   cd api && npx tsx test/golden/region_master_details.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the region_master_details table: npm run golden:bootstrap). Files are written to a temp directory

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, resetSql, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "region_master_details.golden.json")

const failures: string[] = []
const check = (label: string, ok: boolean) => { if (!ok) { failures.push(label) } return ok }
const result: Record<string, unknown> = {}

process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-details-ingest-"))
setupConfig({})

const su = new pg.Client({ connectionString: SUPERUSER_URL })
await su.connect()
await su.query(resetSql(["golden_rmd_r1"]))
const TABLES = ["region_masters", "region_master_versions", "region_master_details", "region_master_detail_versions"].map(t => `${SYSTEM_SCHEMA}.${t}`).join(", ")
await su.query(`TRUNCATE ${TABLES}`)

const registry = await import("kazamap-shared/plugin/registry")
const { DetailSimplifyTolerance, LoadRegionMasterDetails, RegionMasterDetailEstimates, RegionMasterDetailFiles, RegionMasterDetailGroups, RegionMasterDetailStatuses } = await import("../../src/manager/region_master_details")
const { Close } = await import("kazamap-shared/helpers/db")
const { EnsureRegionMasters } = await import("../../src/manager/region_masters")

// ------------------------------------------------------------------ synthetic pack

const dataRoot = mkdtempSync(path.join(tmpdir(), "kazamap-golden-details-"))
const files = mkdtempSync(path.join(tmpdir(), "kazamap-golden-details-files-"))
const label = (s: string) => ({ en_US: s })

/** TWKB of a box (west, south, east, north), the way master geometry is encoded. */
const twkb = async (box: [number, number, number, number]) =>
    (await su.query("SELECT pg_catalog.encode(public.ST_AsTWKB(public.ST_Multi(public.ST_MakeEnvelope($1, $2, $3, $4, 4326)), 6), 'base64') AS g", box)).rows[0].g as string

// Master: state 01 (counties 01001, 01002, 01003, 01004), state 02 (county 02001), state 03 (no counties). Geometries are boxes.
// 01003 overlaps original boundary 01002 by 0.1; 01004 lies inside 01002 (a code absorbed by a neighbor); 01005 is a county valid until 2020-06-01
const masterRows = [
    { level: "state", code: "01", name: label("A"), geometry: await twkb([0, 0, 2, 1]) },
    { level: "county", code: "01001", parent: "01", name: label("A1"), geometry: await twkb([0, 0, 1, 1]) },
    { level: "county", code: "01002", parent: "01", name: label("A2"), geometry: await twkb([1, 0, 2, 0.5]) },
    { level: "county", code: "01003", parent: "01", name: label("A3"), geometry: await twkb([1, 0.4, 2, 1]) },
    { level: "county", code: "01004", parent: "01", name: label("A4"), geometry: await twkb([1.5, 0, 2, 0.5]) },
    { level: "county", code: "01005", parent: "01", name: label("A5"), validTo: "2020-06-01", geometry: await twkb([2, 0, 2.5, 1]) },
    { level: "state", code: "02", name: label("B"), geometry: await twkb([3, 0, 4, 1]) },
    { level: "county", code: "02001", parent: "02", name: label("B1"), geometry: await twkb([3, 0, 4, 1]) },
    { level: "state", code: "03", name: label("C"), geometry: await twkb([5, 0, 6, 1]) },
    // county without geometry (not created)
    { level: "county", code: "02002", parent: "02", name: label("B2") },
]
mkdirSync(path.join(dataRoot, "zd", "data", "masters"), { recursive: true })
writeFileSync(path.join(dataRoot, "zd", "data", "masters", "zd.jsonl"), masterRows.map(r => JSON.stringify(r)).join("\n") + "\n")

// Original boundaries (GeoJSON): 01001 is 2 features (islands), 01002, 03 (the state code itself), and 99999 which is not in the master. One vertex is added to differ from the master geometry
const poly = (code: string, ring: [number, number][]) => ({ type: "Feature", properties: { GEOID: code }, geometry: { type: "Polygon", coordinates: [[...ring, ring[0]]] } })
const county = {
    type: "FeatureCollection",
    features: [
        poly("01001", [[0, 0], [0.5, 0], [0.5, 1], [0, 1]]),
        poly("01001", [[0.5, 0], [1, 0], [1, 0.5], [1, 1], [0.5, 1]]),
        poly("01002", [[1, 0], [2, 0], [2, 0.5], [1.5, 0.5], [1, 0.5]]),
        poly("03", [[5, 0], [6, 0], [6, 1], [5.5, 1], [5, 1]]),
        poly("99999", [[9, 0], [10, 0], [10, 1], [9, 1]]),
    ],
}
writeFileSync(path.join(files, "zd_county.geojson"), JSON.stringify(county))
// Scenario fetched in 2 runs by a required scope (state, max 1)
writeFileSync(path.join(files, "zd_part_01.geojson"), JSON.stringify({ type: "FeatureCollection", features: [county.features[0], county.features[2]] }))
writeFileSync(path.join(files, "zd_part_02.geojson"), JSON.stringify({ type: "FeatureCollection", features: [poly("02001", [[3, 0], [4, 0], [4, 1], [3.5, 1], [3, 1]])] }))
// Scenario for an optional scope with both per-value files and a whole file (onlyIfEmpty) (the N03 shape)
const optFeatures = [county.features[0], county.features[2], poly("02001", [[3, 0], [4, 0], [4, 1], [3.5, 1], [3, 1]])]
writeFileSync(path.join(files, "zd_opt_01.geojson"), JSON.stringify({ type: "FeatureCollection", features: optFeatures.slice(0, 2) }))
writeFileSync(path.join(files, "zd_opt_02.geojson"), JSON.stringify({ type: "FeatureCollection", features: optFeatures.slice(2) }))
writeFileSync(path.join(files, "zd_opt_all.geojson"), JSON.stringify({ type: "FeatureCollection", features: optFeatures }))

const plan = (table: string) => ({
    format: "geojson", columns: [{ source: "GEOID", name: "geoid", type: "text" }], geometry: { type: "native", column: "geom", srid: 4326 }, defaultTable: table, fileImportable: true,
})
const scenario = (id: string, acquire: Record<string, unknown>, table: string) => ({
    id, group: "zd.g", title: label(id), publisher: label("x"), version: "2026", homepage: "https://example.com/", licenseClass: "open", license: "x", attribution: "x",
    acquire: { hosts: ["example.com"], approxBytes: 1, ...acquire }, plan: plan(table), provides: { reference: "zd.county" },
})
const STATE_SCOPE = { id: "state", label: label("state"), values: [{ value: "01", label: label("A") }, { value: "02", label: label("B") }], required: true, max: 1 }
const basemap = (id: string, layers: unknown[]) => ({ id, label: label(id), attribution: "a", style: `data/basemaps/${id}.json`, layers })
const zdPack = (basemaps: unknown[]) => ({
    manifest: { id: "zd", apiVersion: 1, version: "0.0.1", name: label("zd"), license: "Apache-2.0" },
    dir: path.join(dataRoot, "zd"),
    pack: {
        masters: [{
            id: "zd.area", label: label("area"), levels: [{ id: "state", label: label("state") }, { id: "county", label: label("county") }],
            file: "data/masters/zd.jsonl", source: { name: label("zd"), license: "CC0", attribution: "zd", asOf: "2020-01-01" },
        }],
        references: [{ id: "zd.county", label: label("county"), use: "boundary", columns: { code: "geoid", geometry: "geom" } }],
        scenarioGroups: [{ id: "zd.g", label: label("g") }],
        scenarios: [
            scenario("zd.county", { files: [{ url: "https://example.com/tiger/zd_county.geojson", entry: "zd_county.geojson" }] }, "zd_county"),
            scenario("zd.part", { scopes: [STATE_SCOPE], files: [{ url: "https://example.com/tiger/zd_part_{state}.geojson", entry: "zd_part_{state}.geojson", each: "state" }] }, "zd_part"),
            scenario("zd.opt", { scopes: [{ ...STATE_SCOPE, required: false, max: undefined }], files: [
                { url: "https://example.com/tiger/zd_opt_all.geojson", entry: "zd_opt_all.geojson", onlyIfEmpty: "state" },
                { url: "https://example.com/tiger/zd_opt_{state}.geojson", entry: "zd_opt_{state}.geojson", each: "state" },
            ] }, "zd_opt"),
        ],
        generatedBasemaps: basemaps,
    },
})
const BLANK = basemap("zd_blank", [
    { id: "state", master: "zd.area", level: "state", kind: "polygon", detail: { scenario: "zd.county" } },
    { id: "county", master: "zd.area", level: "county", kind: "polygon", minzoom: 4, detail: { scenario: "zd.county" } },
    { id: "label", master: "zd.area", level: ["state", "county"], kind: "point" },
])
const ALT = basemap("zd_alt", [
    { id: "county", master: "zd.area", level: "county", kind: "polygon", detail: { scenario: "zd.part" } },
    // Level array (grouped per level; county shares a group with the layer above)
    { id: "all", master: "zd.area", level: ["state", "county"], kind: "polygon", detail: { scenario: "zd.part" } },
])
const WHOLE = basemap("zd_whole", [{ id: "county", master: "zd.area", level: "county", kind: "polygon", detail: { scenario: "zd.opt" } }])
const use = (basemaps: unknown[]) => {
    const r = registry.UsePluginModules([zdPack(basemaps)] as never)
    check("pack loads", !r.failures.length)
    if (r.failures.length) { console.error(r.failures) }
}
registry.UseActiveRegions(() => null)

const FILES = { "zd.county": [path.join(files, "zd_county.geojson")], "zd.part": [path.join(files, "zd_part_01.geojson"), path.join(files, "zd_part_02.geojson")] }
const load = async (options: { force?: boolean, files?: Record<string, string[]> } = {}) => {
    const stages: string[] = []
    try {
        const r = await LoadRegionMasterDetails({ files: FILES, ...options, signal: AbortSignal.timeout(120_000), progress: p => {
            // Runs fetched separately per scope value are labeled with the run number and total, then the name
            const chunk = p.chunk ? ` chunk ${p.chunk.index + 1}/${p.chunk.labels.length} ${JSON.stringify(p.chunk.labels[p.chunk.index])}` : ""
            const s = `${p.scenario} ${p.index}/${p.total} ${p.stage}${chunk}${p.group ? ` ${p.group}` : ""}${p.step ? ` ${p.step.done}/${p.step.total}` : ""}`
            if (stages.at(-1) !== s) { stages.push(s) }
        } })
        // The as-of date is "today", so no date is shown (counts only)
        return { ...r, unchanged: r.unchanged.map(g => ({ ...g, days: g.days.length })), stages }
    } catch (e) {
        return { error: `${(e as { reason?: string }).reason ?? "error"}: ${(e as Error).message}`, stages }
    }
}
const rows = async () => (await su.query(`SELECT master_id, level, source, code, zoom, public.ST_NPoints(geom) AS points,
        pg_catalog.round(public.ST_Area(geom)::numeric, 4)::float8 AS area, public.GeometryType(geom) AS type
    FROM ${SYSTEM_SCHEMA}.region_master_details ORDER BY master_id, level, source, zoom, code`)).rows
const versions = async () => (await su.query(`SELECT master_id, level, source, scenario_version, pg_catalog.length(master_sha256) AS sha_len,
        pg_catalog.cardinality(as_of) AS days, row_count, filled_codes, partial_codes, simplify, elapsed_ms > 0 AS timed
    FROM ${SYSTEM_SCHEMA}.region_master_detail_versions ORDER BY master_id, level, source`)).rows

// ------------------------------------------------------------------ groups

use([BLANK, ALT])
result.groups = RegionMasterDetailGroups().map(g => ({ ...g, days: g.days.length }))
result.tolerance = [11, 12, 13].map(z => DetailSimplifyTolerance(z))
// Before fetching: master_not_loaded when the master is not mirrored; missing once mirrored; the estimate comes from approxBytes
result.statuses_no_master = await RegionMasterDetailStatuses().catch((e: { reason?: string }) => e.reason)
await EnsureRegionMasters()
result.statuses_before = (await RegionMasterDetailStatuses()).map(s => ({ ...s, days: s.days.length }))
result.estimates_before = await RegionMasterDetailEstimates()

// ------------------------------------------------------------------ fetch

result.load_first = await load()
result.rows_first = await rows()
result.versions_first = await versions()
// z14 state 01 is the union of the original boundaries of counties 01001 and 01002 and the master geometry of 01003 (area equals the master's state, 2)
const z14 = (code: string, level: string, source = "zd.county") =>
    (result.rows_first as { level: string, code: string, zoom: number, source: string, area: number, points: number }[]).find(r => r.code === code && r.level === level && r.zoom === 14 && r.source === source)
check("state 01 covers its counties", z14("01", "state")?.area === 2)
check("county 01001 is one shape of two features", z14("01001", "county")?.area === 1)
check("unknown code is not used", !(result.rows_first as { code: string }[]).some(r => r.code === "99999"))
check("no shape, no row", !(result.rows_first as { code: string }[]).some(r => r.code === "02002"))
check("master shape minus the source", z14("01003", "county")?.area === 0.5)
check("code absorbed by a neighbour has no row", !(result.rows_first as { code: string }[]).some(r => r.code === "01004"))
check("past county is not used", !(result.rows_first as { code: string }[]).some(r => r.code === "01005"))

// After fetching: current; the estimate is the previous duration (seconds are not shown)
result.statuses_after = (await RegionMasterDetailStatuses()).map(s => ({ ...s, days: s.days.length }))
result.estimates_after = (await RegionMasterDetailEstimates({ force: true })).map(e => ({ ...e, seconds: e.seconds > 0 }))

// Stale when fetched at 2020-03-01 (01005 valid); not stale at 2021-01-01 (the same rows as today)
const setAsOf = (day: string) => su.query(`UPDATE ${SYSTEM_SCHEMA}.region_master_detail_versions SET as_of = ARRAY[$1::date] WHERE source = 'zd.county'`, [day])
const states = async () => (await RegionMasterDetailStatuses()).map(s => `${s.level}/${s.scenario} ${s.state} ${s.reasons.join(",")}`)
await setAsOf("2020-03-01")
result.statuses_past_day = await states()
result.load_past_day = await load()
await setAsOf("2021-01-01")
result.statuses_same_rows = await states()

result.load_again = await load()
result.load_force = await load({ force: true })
result.versions_force = await versions()

// Supplied files are insufficient (only groups to be re-fetched are checked)
result.load_missing_file = await load({ force: true, files: { "zd.county": [], "zd.part": FILES["zd.part"] } })
check("missing file keeps the rows", (await rows()).length === (result.rows_first as unknown[]).length)

// Whole file: passing one whole file instead of per-value files makes an optional scope read once as a whole.
// The list (GET .../detail_files) shows it as whole. The rows read are the same as when read per value
{
    use([BLANK, ALT, WHOLE])
    const optRows = async () => (await rows()).filter(r => r.source === "zd.opt")
    result.whole_files = (await RegionMasterDetailFiles()).find(f => f.scenario === "zd.opt")
    result.load_opt_split = await load({ force: true, files: { ...FILES, "zd.opt": [path.join(files, "zd_opt_01.geojson"), path.join(files, "zd_opt_02.geojson")] } })
    const split = await optRows()
    result.load_opt_whole = await load({ force: true, files: { ...FILES, "zd.opt": [path.join(files, "zd_opt_all.geojson")] } })
    const whole = await optRows()
    check("whole file reads the same rows as the split files", split.length > 0 && JSON.stringify(split) === JSON.stringify(whole))
    check("whole file is listed", (result.whole_files as { whole?: { name: string }[] } | undefined)?.whole?.[0]?.name === "zd_opt_all.geojson")
}

// Remove groups no longer used
use([BLANK])
result.load_removed = await load()
result.versions_removed = await versions()

// Master not mirrored (data file empty = 0 rows, or file missing)
writeFileSync(path.join(dataRoot, "zd", "data", "masters", "zd.jsonl"), "")
result.load_empty_master = await load()
rmSync(path.join(dataRoot, "zd", "data", "masters", "zd.jsonl"))
await su.query(`TRUNCATE ${SYSTEM_SCHEMA}.region_masters, ${SYSTEM_SCHEMA}.region_master_versions`)
result.load_no_master = await load()
check("no master keeps the rows", (await rows()).length > 0)

await su.query(`TRUNCATE ${TABLES}`)
await su.end()
await Close()

result.failures = failures
compareGolden(GOLDEN_PATH, result)
if (failures.length) {
    console.error("[GOLDEN] failures", failures)
    process.exit(1)
}
process.exit(0)
