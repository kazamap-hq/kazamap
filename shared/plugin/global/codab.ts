// Scenario for HDX COD-AB (Common Operational Datasets - Administrative Boundaries, OCHA), a world-wide layer.
// Administrative boundaries and P-codes (administrative division codes) used by UN agencies and governments in humanitarian work. One file per country and per level (admin0 and below).
//
// Sources:
// - The HDX CKAN API (package_show, package_search for cod-ab-*). Of 170 datasets, 113 countries use the standard OCHA form
//   (<iso3>_admin_boundaries.shp.zip containing <iso3>_admin<N>.shp, adminlines and adminpoints; columns admN_pcode, admN_name to name3, the pcode of the level above, lang to lang3, valid_on, version and others;
//   .cpg is UTF-8 and .prj is WGS84). The rest are older versions whose form differs per country, so they are not included (geoBoundaries covers them).
// - Licenses are mostly CC BY-IGO 3.0 (two are CC BY, one is hdx-other). For 15 countries (AGO, MYS, SAU and others) the original source or method
//   in the world-wide metadata (metadata.csv of cod-ab-global) mentions GADM, so GADM terms (non-commercial) may apply; they are usage_dependent (the "!" on screen).
// - Download URLs (https://data.humdata.org/dataset/cod-ab-<iso3>/resource/<resource UUID>/download/<file name>) redirect with 302 to a signed
//   S3 URL (https://s3.us-east-1.amazonaws.com/hdx-production-filestore/...). The resource UUID is kept per value as a URL part (parts).
// - There is also one world-wide file (global_admin_boundaries_*.gdb.zip, about 1.1 GB), but even one country would download 1.1 GB each time, so it is not used.
//   The third-party mirror (FieldMaps) has not been updated since 2024, so it is not used either.
// - OCHA's note about the lines on the map ("does not imply official UN endorsement or acceptance") goes into notices.
//
// SECURITY (SSRF, fetch hosts): acquire.hosts are data.humdata.org and s3.us-east-1.amazonaws.com (the HDX redirect target; a path-style host that serves any bucket).
// The URL host is fixed in the template; only parts from the fixed list below enter {country.iso} and {country.resource} (SCENARIO_SCOPE_PART_VALUE_RE rejects "/").
// S3 is reached only through the redirect. When changing: keep hosts fixed and parts restricted to the fixed list.

import type { ScenarioDef, ScenarioGroupDef, ScenarioScopeDef } from "../types"
import { CODAB_MAX_LEVEL, CODAB_VERSION, GLOBAL_DATA_BYTES } from "./summary"

const HOSTS = ["data.humdata.org", "s3.us-east-1.amazonaws.com"]
/** Number of countries that can be chosen in one import (same as geoBoundaries) */
const COUNTRIES_MAX = 20

export const CODAB_GROUPS: ScenarioGroupDef[] = [
    { id: "global.hdx", label: { en_US: "HDX (UN OCHA)" } },
]

/** The countries of that level (CodabCountryValues in codab_values.ts, via scope_data.ts) */
export const CodabDataFile = (level: number) => `data/codab_adm${level}.json`

/** Chosen by country (there is no whole file, so choose one or more). The value is alpha-3; parts are the lowercase alpha-3 (iso) and the HDX resource UUID (resource). */
const countryScope = (level: number): ScenarioScopeDef => ({
    id: "country",
    label: { en_US: "Countries and territories" },
    // The country list (name, license, size, URL parts) is a data file list read only by the api
    list: { data: CodabDataFile(level) },
    required: true,
    max: COUNTRIES_MAX,
    hint: {
        en_US: "Each country has its own source (the ! mark means its terms need reading). Sizes are of the zip with all levels of the country.",
    },
})

const LEVELS: { level: number, title: ScenarioDef["title"], hint: ScenarioDef["hint"] }[] = [
    {
        level: 0,
        title: { en_US: "Country boundaries (admin0, per country)" },
        hint: { en_US: "Country outline per country." },
    },
    {
        level: 1,
        title: { en_US: "First-level divisions (admin1: states, provinces, …)" },
        hint: { en_US: "Boundaries and P-codes of states, provinces, regions, …" },
    },
    {
        level: 2,
        title: { en_US: "Second-level divisions (admin2: districts, counties, …)" },
        hint: { en_US: "Boundaries and P-codes of districts, counties, … (what this level means differs by country)." },
    },
    {
        level: 3,
        title: { en_US: "Third-level divisions (admin3)" },
        hint: { en_US: "What this level means differs by country. Available for some countries only." },
    },
    {
        level: 4,
        title: { en_US: "Fourth-level divisions (admin4)" },
        hint: { en_US: "Available for a few countries only." },
    },
]


export const CODAB_SCENARIOS: ScenarioDef[] = LEVELS.filter(l => l.level <= CODAB_MAX_LEVEL).map(({ level, title, hint }) => {
    const scope = countryScope(level)
    const adm = `adm${level}`
    return {
        id: `global.cod.adm${level}`,
        group: "global.hdx",
        title: { en_US: `COD-AB ${title.en_US}` },
        hint,
        publisher: { en_US: "UN OCHA and national agencies" },
        version: CODAB_VERSION,
        licenseClass: "open",
        license: "CC BY-IGO 3.0 (most countries) / the license of each country's file",
        attribution: "OCHA Common Operational Datasets - Administrative Boundaries (COD-AB), via HDX (https://data.humdata.org)",
        homepage: "https://data.humdata.org/dashboards/cod",
        boundaryPolicy: {
            en_US: "Lines collected by OCHA from each country's government and others (used in common by UN agencies in humanitarian operations)",
        },
        notices: [{
            en_US: "The boundaries and names shown and the designations used do not imply official endorsement or acceptance by the United Nations.",
        }],
        acquire: {
            hosts: HOSTS,
            scopes: [scope],
            files: [{
                url: "https://data.humdata.org/dataset/cod-ab-{country.iso}/resource/{country.resource}/download/{country.iso}_admin_boundaries.shp.zip",
                entry: `{country.iso}_admin${level}.shp`,
                each: "country",
            }],
            approxBytes: GLOBAL_DATA_BYTES[CodabDataFile(level)],
        },
        plan: {
            format: "shapefile",
            encoding: "utf-8",
            columns: [
                { source: `${adm}_pcode`, name: "pcode", type: "text" },
                { source: `${adm}_name`, name: "name", type: "text" },
                { source: `${adm}_name1`, name: "name1", type: "text" },
                { source: `${adm}_name2`, name: "name2", type: "text" },
                { source: `${adm}_name3`, name: "name3", type: "text" },
                // The P-code of the level above (for admin1, the country's P-code), and from admin2 down also the country's P-code
                ...(level > 0 ? [{ source: `adm${level - 1}_pcode`, name: "parent_pcode", type: "text" as const }] : []),
                ...(level > 1 ? [{ source: "adm0_pcode", name: "country_pcode", type: "text" as const }] : []),
                { source: "lang", name: "lang", type: "text" },
                { source: "lang1", name: "lang1", type: "text" },
                { source: "lang2", name: "lang2", type: "text" },
                { source: "lang3", name: "lang3", type: "text" },
                { source: "valid_on", name: "valid_on", type: "date" },
                { source: "version", name: "version", type: "text" },
            ],
            geometry: { type: "native", column: "geom", srid: 4326 },
            defaultTable: `cod_${adm}`,
            fileImportable: true,
            indexes: [["pcode"]],
        },
    }
})
