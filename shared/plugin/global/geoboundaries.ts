// Scenario for geoBoundaries (gbOpen), a world-wide layer: administrative boundaries per country and per level (ADM0 to ADM4).
// Lets users import state and county boundaries even for countries whose national agency does not publish GIS data.
//
// Sources:
// - The list at the API (https://www.geoboundaries.org/api/current/gbOpen/ALL/ALL/) and CITATION-AND-USE-geoBoundaries.txt inside the zip
// - What geoBoundaries made (code, derivatives) is CC BY 4.0, and attribution is required ("geoBoundaries" and https://www.geoboundaries.org).
//   In addition, each file follows its original source and license (25 kinds: ODbL, CC BY, public domain and others) -> the license of each scope value (country)
// - Files live on GitHub LFS (github.com redirects to media.githubusercontent.com). The version is pinned to commit 9469f09
// - A zip holds a Shapefile (no .cpg), GeoJSON, TopoJSON and simplified versions. GeoJSON (UTF-8, so the encoding is known) is read. WGS84
// - Columns: shapeName (name), shapeISO (ISO 3166-2 etc.; None if absent), shapeID, shapeGroup (country alpha-3), shapeType (ADM1 etc.)
// - Boundary policy: per-country files keep the lines of their original sources (OpenStreetMap, national statistics offices, OCHA and others).
//   The world-wide CGAZ (which replaces disputed areas with US State Department lines) is not used.
//
// SECURITY (SSRF, fetch hosts): acquire.hosts are only github.com and media.githubusercontent.com (the LFS redirect target).
// The URL is a template pinned to a commit, and only the fixed list below (alpha-3) enters {country}. When changing: keep hosts fixed and the commit pinned.

import type { ScenarioDef, ScenarioGroupDef, ScenarioScopeDef } from "../types"
import { GLOBAL_DATA_BYTES } from "./summary"

const COMMIT = "9469f09"
const HOSTS = ["github.com", "media.githubusercontent.com"]
const BASE = `https://github.com/wmgeolab/geoBoundaries/raw/${COMMIT}/releaseData/gbOpen`
/** Number of countries that can be chosen in one import (ADM1 of Japan alone is 45 MB) */
const COUNTRIES_MAX = 20

export const GEOBOUNDARIES_GROUPS: ScenarioGroupDef[] = [
    { id: "global.geoboundaries", label: { en_US: "geoBoundaries (William & Mary)" } },
]

/** The countries of that level (GbCountryValues in geoboundaries_values.ts, via scope_data.ts) */
export const GbDataFile = (level: number) => `data/geoboundaries_adm${level}.json`

/** Chosen by country (there is no whole file, so choose one or more). The value is alpha-3 (enters {country} in the URL). */
const countryScope = (level: number): ScenarioScopeDef => ({
    id: "country",
    label: { en_US: "Countries and territories" },
    // The country list (name, license, size) is a data file list read only by the api
    list: { data: GbDataFile(level) },
    required: true,
    max: COUNTRIES_MAX,
    hint: {
        en_US: "Each country has its own source and license (the ! mark means its terms need reading).",
    },
})

const LEVELS: { level: number, title: ScenarioDef["title"], hint: ScenarioDef["hint"], table: string }[] = [
    {
        level: 0, table: "gb_adm0",
        title: { en_US: "Country boundaries (ADM0, per country)" },
        hint: { en_US: "Detailed country outline per country (finer than Natural Earth)." },
    },
    {
        level: 1, table: "gb_adm1",
        title: { en_US: "First-level divisions (ADM1: states, provinces, …)" },
        hint: { en_US: "Boundaries of states, provinces, regions, …" },
    },
    {
        level: 2, table: "gb_adm2",
        title: { en_US: "Second-level divisions (ADM2: districts, counties, …)" },
        hint: { en_US: "Boundaries of districts, counties, … (what this level means differs by country)." },
    },
    {
        level: 3, table: "gb_adm3",
        title: { en_US: "Third-level divisions (ADM3)" },
        hint: { en_US: "What this level means differs by country. Available for some countries only." },
    },
    {
        level: 4, table: "gb_adm4",
        title: { en_US: "Fourth-level divisions (ADM4)" },
        hint: { en_US: "Available for a few countries only." },
    },
]

export const GEOBOUNDARIES_SCENARIOS: ScenarioDef[] = LEVELS.map(({ level, title, hint, table }) => {
    const scope = countryScope(level)
    const adm = `ADM${level}`
    return {
        id: `global.gb.adm${level}`,
        group: "global.geoboundaries",
        title,
        hint,
        publisher: { en_US: "geoBoundaries (William & Mary geoLab)" },
        version: COMMIT,
        licenseClass: "open",
        license: "CC BY 4.0 (geoBoundaries) + the license of each country's source",
        attribution: "geoBoundaries (https://www.geoboundaries.org)",
        homepage: "https://www.geoboundaries.org/",
        boundaryPolicy: {
            en_US: "Lines of each country's source (OpenStreetMap, national statistics offices, OCHA, …). Disputed areas follow each source.",
        },
        acquire: {
            hosts: HOSTS,
            scopes: [scope],
            files: [{ url: `${BASE}/{country}/${adm}/geoBoundaries-{country}-${adm}-all.zip`, entry: `geoBoundaries-{country}-${adm}.geojson`, each: "country" }],
            approxBytes: GLOBAL_DATA_BYTES[GbDataFile(level)],
        },
        plan: {
            format: "geojson",
            columns: [
                { source: "shapeGroup", name: "country_iso3", type: "text" },
                { source: "shapeType", name: "level", type: "text" },
                { source: "shapeName", name: "name", type: "text" },
                { source: "shapeISO", name: "iso_code", type: "text" },
                { source: "shapeID", name: "shape_id", type: "text" },
            ],
            geometry: { type: "native", column: "geom", srid: 4326 },
            defaultTable: table,
            fileImportable: true,
            indexes: [["country_iso3"]],
        },
    }
})
