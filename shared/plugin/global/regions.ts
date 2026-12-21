// Region name of Microsoft building footprint tiles (RegionName) -> country code (alpha-3). Used as the key to look up display name translations (texts[locale].countries and regions).
// Used by both buildings_values.ts (api only) and texts.ts (web UI too), so it does not import the tile list (buildings_data.ts).
import { COUNTRIES } from "./countries"

/** Form that matches a region name with spaces removed (such as "AntiguaandBarbuda") against the English names of the Natural Earth list */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "")
const ALPHA3_BY_SQUASHED = new Map(COUNTRIES.map(c => [squash(c[3]), c[1]]))
const ALPHA3_BY_ALPHA2 = new Map(COUNTRIES.map(c => [c[0], c[1]]))

/** Region names that do not match Natural Earth English names -> country code (alpha-2; matched against the release's list) */
const REGION_COUNTRY: Readonly<Record<string, string>> = {
    CongoDRC: "CD", Curacao: "CW", Czechia: "CZ", FYROMakedonija: "MK", KingdomofSaudiArabia: "SA", RepublicofYemen: "YE",
    SaintHelenaAscensionandTristandaCunha: "SH", StKittsandNevis: "KN", StMartin: "MF", "leSaint-Martin": "MF", StVincentandtheGrenadines: "VC",
    StateofQatar: "QA", SultanateofOman: "OM", Swaziland: "SZ", "Timor-Leste": "TL", USVirginIslands: "VI", UnitedStates: "US",
}

/** alpha-2 -> alpha-3 (null if none) */
export const Alpha3OfAlpha2 = (alpha2: string): string | null => ALPHA3_BY_ALPHA2.get(alpha2) ?? null

/** Region name -> country code (alpha-3). Null for non-country regions (continents, overseas departments, disputed areas; their translations are looked up in texts[locale].regions by region name). */
export const RegionCountryAlpha3 = (region: string): string | null =>
    ALPHA3_BY_SQUASHED.get(squash(region)) ?? (Object.hasOwn(REGION_COUNTRY, region) ? ALPHA3_BY_ALPHA2.get(REGION_COUNTRY[region]) ?? null : null)
