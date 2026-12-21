// Scenario for WorldPop population grids, a world-wide layer. A raster scenario (Plan is kind: "raster"; only the map-ready COG).
//
// Sources:
// - REST (https://hub.worldpop.org/rest/data/pop): G2_CN_POP_R25A_100m (per country, 100 m, constrained = distributed only near buildings where people live) has
//   242 countries x 2015 to 2030. One GeoTIFF per country and year (https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A/<year>/<ISO3>/v1/100m/constrained/
//   <iso3>_pop_<year>_CN_100m_R2025A_v1.tif; ISO3 appears in both upper and lower case; Kenya 2026 is 70 MB, the US 1.5 GB). Values are estimated population (people) per cell, WGS84.
// - G2_MOS_POP_R25A_1km (world mosaic, 1 km, adjusted to UN estimates) is one file per year (about 290 MB).
// - License is CC BY 4.0 (https://hub.worldpop.org/data/licence.txt). Attribution is WorldPop (University of Southampton).
// - The country list and sizes are generated from the REST API by tools/worldpop.mts into worldpop_data.ts (the code in the URL is the file's own; Kosovo is XKX).
//
// One import takes one file (a raster import is one image), so exactly one country and one year are chosen.

import type { LocalizedText, ScenarioDef, ScenarioGroupDef, ScenarioScopeDef } from "../types"
import { WORLDPOP_COUNTRIES, WORLDPOP_YEARS } from "./worldpop_data"

const HOSTS = ["data.worldpop.org"]
const BASE = "https://data.worldpop.org/GIS/Population/Global_2015_2030/R2025A"

export const WORLDPOP_GROUPS: ScenarioGroupDef[] = [
    { id: "global.worldpop", label: { en_US: "WorldPop (University of Southampton)" } },
]

const yearScope: ScenarioScopeDef = {
    id: "year",
    label: { en_US: "Year" },
    values: WORLDPOP_YEARS.map(y => ({ value: y, label: { en_US: y } })),
    required: true,
    max: 1,
    hint: { en_US: "The year of the estimate (future years are projections)." },
}

const countryScope: ScenarioScopeDef = {
    id: "country",
    label: { en_US: "Country or territory" },
    values: WORLDPOP_COUNTRIES.map(([iso3, bytes, name]) => ({
        value: iso3, label: { en_US: name }, approxBytes: bytes, parts: { iso: iso3.toLowerCase() },
    })),
    required: true,
    max: 1,
}

const COMMON = {
    group: "global.worldpop",
    publisher: { en_US: "WorldPop (University of Southampton)" } satisfies LocalizedText,
    version: "R2025A v1",
    licenseClass: "open",
    license: "CC BY 4.0",
    attribution: "WorldPop (www.worldpop.org), University of Southampton. Global2 R2025A v1",
    homepage: "https://hub.worldpop.org/project/categories?id=3",
    raster: { format: "geotiff", fileImportable: true },
} satisfies Partial<ScenarioDef>

export const WORLDPOP_SCENARIOS: ScenarioDef[] = [
    {
        ...COMMON,
        id: "global.worldpop.pop100m",
        title: { en_US: "Population (100 m, per country)" },
        hint: {
            en_US: "Image of the estimated number of people per grid cell (about 100 m), placed only near buildings where people live.",
        },
        acquire: {
            hosts: HOSTS,
            scopes: [countryScope, yearScope],
            files: [{
                url: `${BASE}/{year}/{country}/v1/100m/constrained/{country.iso}_pop_{year}_CN_100m_R2025A_v1.tif`,
                entry: "{country.iso}_pop_{year}_CN_100m_R2025A_v1.tif",
                each: "country",
            }],
            approxBytes: WORLDPOP_COUNTRIES.reduce((sum, c) => sum + c[1], 0),
        },
    },
    {
        ...COMMON,
        id: "global.worldpop.pop1km",
        title: { en_US: "Population (1 km, world)" },
        hint: {
            en_US: "Image of the estimated number of people per grid cell (about 1 km) for the whole world, adjusted to the UN estimates.",
        },
        acquire: {
            hosts: HOSTS,
            scopes: [yearScope],
            files: [{
                url: `${BASE}/{year}/0_Mosaicked/v1/1km_ua/constrained/global_pop_{year}_CN_1km_R2025A_UA_v1.tif`,
                entry: "global_pop_{year}_CN_1km_R2025A_UA_v1.tif",
            }],
            approxBytes: 290_000_000,
        },
    },
]
