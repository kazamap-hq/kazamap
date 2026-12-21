// Scenario for Natural Earth, a world-wide layer. Lets users import country, state/province boundaries and city points even for countries whose
// national agency does not publish GIS data (scale 1:10 million, so coarse: for display and aggregation).
//
// Sources:
// - License: public domain (https://www.naturalearthdata.com/about/terms-of-use/). No permission or attribution is required; if you credit it, use
//   "Made with Natural Earth."
// - Download host: the NACIS CDN (naciscdn.org; links on the distribution page return 500 to curl, and GDAL docs also point at naciscdn.org).
//   The zip listing, .prj (WGS84), .cpg (UTF-8) and DBF columns were checked against the real files.
// - Versions: admin-0 and admin-1 are 5.1.1, populated places are 5.1.2 (VERSION.txt inside the zip).
// - Boundary lines: the default draws de facto control (the side that actually governs the land). Disputed areas are a separate layer (disputed areas),
//   and there are per-country points-of-view (POV) versions. Only the default version is taken here (the official lines are not bundled; users import them).
// - Each layer is one world-wide file, so the country scope filters rows instead of choosing a file (ScenarioScopeDef.rows). The country code is ISO 3166-1 alpha-2
//   (admin-0 uses ISO_A2_EH, which fills in countries whose ISO_A2 is -99 such as France and Norway; admin-1 and cities use iso_a2 / ISO_A2).
//   Cities do not fully match admin-0: French overseas departments get separate codes such as GF and RE, and Kosovo is -99 (kept as in Natural Earth).
//
// SECURITY (SSRF, fetch hosts): acquire.hosts is only naciscdn.org. The URL is fixed; scope values do not enter the URL, only the row condition of the
// import SQL (and values come from the fixed list below). When changing: keep the host fixed and never put scope values into URLs.

import type { ScenarioDef, ScenarioGroupDef, ScenarioPlanDef, ScenarioScopeDef } from "../types"
import { COUNTRIES } from "./countries"

const HOST = "naciscdn.org"
const BASE = `https://${HOST}/naturalearth/10m/cultural`

export const NATURAL_EARTH_GROUPS: ScenarioGroupDef[] = [
    { id: "global.naturalearth", label: { en_US: "Natural Earth" } },
]

/** Chosen by country (the whole world if none is chosen). column is the country code column of that file. */
const countryScope = (column: string): ScenarioScopeDef => ({
    id: "country",
    label: { en_US: "Countries and territories" },
    values: COUNTRIES.map(([code, , , en]) => ({ value: code, label: { en_US: en } })),
    rows: { column },
    hint: {
        en_US: "The whole-world file is downloaded and only the rows of the selected countries are imported.",
    },
})

/** Common parts (distributor, publisher, license, attribution, boundary lines) */
const common = {
    group: "global.naturalearth",
    publisher: { en_US: "Natural Earth (NACIS)" },
    licenseClass: "public_domain" as const,
    license: "Public domain (Natural Earth terms of use: no permission needed, credit optional)",
    attribution: "Made with Natural Earth.",
    boundaryPolicy: {
        en_US: "De facto boundaries (drawn by who controls the territory). Disputed areas are in a separate Natural Earth theme.",
    },
}

type Column = [source: string, type?: "bigint" | "integer" | "double precision"]
/** Columns: source column name -> lower case (the "_EH" of ISO_A2_EH and similar is dropped) */
const columnsOf = (cols: Column[]): ScenarioPlanDef["columns"] =>
    cols.map(([source, type]) => ({ source, name: source.toLowerCase().replace(/_eh$/, ""), type: type ?? "text" }))
/** Names (main languages; Natural Earth also has columns for other languages) */
const NAMES = ["AR", "DE", "EN", "ES", "FR", "JA", "KO", "PT", "RU", "ZH"]
const names = (lower: boolean): Column[] => NAMES.map(l => [`${lower ? "name" : "NAME"}_${lower ? l.toLowerCase() : l}`])

const plan = (cols: Column[], defaultTable: string, index: string): ScenarioPlanDef => ({
    format: "shapefile",
    columns: columnsOf(cols),
    geometry: { type: "native", column: "geom", srid: 4326 },
    defaultTable,
    fileImportable: true,
    indexes: [[index]],
})

export const NATURAL_EARTH_SCENARIOS: ScenarioDef[] = [
    {
        id: "global.ne.admin0",
        title: { en_US: "Admin 0 – Countries (1:10m)" },
        hint: {
            en_US: "Boundaries of countries and dependencies (258 features), with population and GDP estimates, ISO codes and UN regions.",
        },
        ...common,
        version: "5.1.1",
        homepage: "https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-0-countries/",
        // A file the user downloaded and passes in is also imported as reference data
        detect: { columns: ["ADM0_A3", "ISO_A2_EH", "SOVEREIGNT"], geometry: true },
        acquire: {
            hosts: [HOST],
            scopes: [countryScope("ISO_A2_EH")],
            files: [{ url: `${BASE}/ne_10m_admin_0_countries.zip`, entry: "ne_10m_admin_0_countries.shp" }],
            approxBytes: 4_930_492,
        },
        plan: plan([
            ["ISO_A2_EH"], ["ISO_A3_EH"], ["ISO_N3_EH"], ["ADM0_A3"], ["NAME"], ["NAME_LONG"], ["FORMAL_EN"], ["ADMIN"], ["SOVEREIGNT"], ["SOV_A3"],
            ["TYPE"], ["CONTINENT"], ["REGION_UN"], ["SUBREGION"], ["REGION_WB"],
            ["POP_EST", "bigint"], ["POP_YEAR", "integer"], ["GDP_MD", "bigint"], ["GDP_YEAR", "integer"], ["ECONOMY"], ["INCOME_GRP"],
            ["WIKIDATAID"], ["NE_ID", "bigint"], ...names(false),
        ], "ne_countries", "iso_a2"),
        // Country code (global.iso3166_1) -> country polygon reference data. Where several rows share a code (France and Clipperton Island, for example), they are merged with ST_Union
        provides: { reference: "global.country" },
    },
    {
        id: "global.ne.admin1",
        title: { en_US: "Admin 1 – States, provinces (1:10m)" },
        hint: {
            en_US: "First-level administrative divisions (about 4,600 features) with ISO 3166-2 and HASC codes. Some small countries have none.",
        },
        ...common,
        version: "5.1.1",
        homepage: "https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-admin-1-states-provinces/",
        acquire: {
            hosts: [HOST],
            scopes: [countryScope("iso_a2")],
            files: [{ url: `${BASE}/ne_10m_admin_1_states_provinces.zip`, entry: "ne_10m_admin_1_states_provinces.shp" }],
            approxBytes: 14_909_524,
        },
        plan: plan([
            ["iso_a2"], ["adm0_a3"], ["admin"], ["adm1_code"], ["iso_3166_2"], ["code_hasc"], ["name"], ["name_alt"], ["name_local"],
            ["type"], ["type_en"], ["region"], ["postal"], ["latitude", "double precision"], ["longitude", "double precision"],
            ["wikidataid"], ["ne_id", "bigint"], ...names(true),
        ], "ne_admin1", "iso_3166_2"),
    },
    {
        id: "global.ne.places",
        title: { en_US: "Populated places (1:10m)" },
        hint: {
            en_US: "Points of capitals, major cities and towns (about 7,300 features) with population estimates.",
        },
        ...common,
        version: "5.1.2",
        homepage: "https://www.naturalearthdata.com/downloads/10m-cultural-vectors/10m-populated-places/",
        acquire: {
            hosts: [HOST],
            scopes: [countryScope("ISO_A2")],
            files: [{ url: `${BASE}/ne_10m_populated_places.zip`, entry: "ne_10m_populated_places.shp" }],
            approxBytes: 2_811_199,
        },
        plan: plan([
            ["ISO_A2"], ["ADM0_A3"], ["ADM0NAME"], ["ADM1NAME"], ["NAME"], ["NAMEASCII"], ["FEATURECLA"],
            ["ADM0CAP", "integer"], ["WORLDCITY", "integer"], ["MEGACITY", "integer"], ["SCALERANK", "integer"],
            ["POP_MAX", "bigint"], ["POP_MIN", "bigint"], ["LATITUDE", "double precision"], ["LONGITUDE", "double precision"],
            ["TIMEZONE"], ["WIKIDATAID"], ["NE_ID", "bigint"], ...names(false),
        ], "ne_places", "iso_a2"),
    },
]
