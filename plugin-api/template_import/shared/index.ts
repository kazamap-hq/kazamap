// Import pack (kind: "import") template (see kazamap's docs/plugins/README.md).
// A declaration-only pack without a region. It may only have scenarioGroups, scenarios, references and texts (other fields make it fail to load).
// SQL templates (normalizers, code keys, grids), format readers and geocoders belong to region packs (packs with code need to be handled as trusted).
//
// A scenario has the same shape as a scenario exported (JSON) after saving it with "keep as a scenario" on kazamap's import screen.
// Copy the exported JSON's plan (tables and seriesRules for a whole scenario) as is, and fill in the empty publisher, license and attribution
// to make it a pack scenario (kazamap's docs/guide/import-scenarios.md).
// The single example below imports a CSV with latitude and longitude columns from a given file. After copying, change the "template_import." id prefix to the pack's id.
//
// Only the contract's types (import type ... from "kazamap-plugin-api") and files in this pack may be imported.
import type { RegionPack, ScenarioDef, ScenarioGroupDef } from "kazamap-plugin-api"

const GROUPS: ScenarioGroupDef[] = [
    { id: "template_import.example", label: { en_US: "Example publisher", ja_JP: "配布元の例" } },
]

const SCENARIOS: ScenarioDef[] = [
    {
        id: "template_import.facilities",
        group: "template_import.example",
        title: { en_US: "Facilities (CSV with latitude and longitude)", ja_JP: "施設の一覧（緯度経度の CSV）" },
        hint: { en_US: "Drop the CSV downloaded from the publisher.", ja_JP: "配布元から落とした CSV を渡してください。" },
        publisher: { en_US: "Example publisher", ja_JP: "配布元の例" },
        version: "2026-01-01",
        licenseClass: "open",
        license: "CC BY 4.0",
        attribution: "Example publisher",
        homepage: "https://example.com/",
        // Recognizes by columns whether a file given on the import screen belongs to this scenario (on a match, offers to import with it; never applied automatically)
        detect: { formats: ["csv"], columns: ["name", "lat", "lon"] },
        plan: {
            format: "csv",
            encoding: "utf-8",
            columns: [
                { source: "name", name: "name", type: "text" },
                { source: "category", name: "category", type: "text" },
                { source: "lat", name: "lat", type: "double precision" },
                { source: "lon", name: "lon", type: "double precision" },
            ],
            geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom" },
            defaultTable: "facilities",
            fileImportable: true,
        },
        // To fetch automatically, write acquire (the hosts allowed for fetching are reviewed by a person during judging). Example:
        // acquire: { hosts: ["example.com"], files: [{ url: "https://example.com/facilities.csv" }], approxBytes: 100000 },
        // To read every table split from a zip (a whole scenario), write tables and seriesRules (the same shape as the grouping rules in step 2
        // of the import screen) instead of plan. Example:
        // seriesRules: { version: 1, exclude: ["*/readme.csv"], groups: [{ match_re: "facilities_(\\d{4})\\.csv", series: "facilities_{1}" }] },
        // tables: [{ rule: 0, match: null, plan: { format: "csv", ... } }, { rule: null, match: { format: "csv", columns: ["name"] }, plan: { ... } }],
    },
]

const pack: RegionPack = {
    scenarioGroups: GROUPS,
    scenarios: SCENARIOS,
}

export default pack
