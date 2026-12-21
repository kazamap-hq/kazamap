// Country list of geoBoundaries (data file lists for the scopes). Read only by the api (via scope_data.ts); not bundled into the web UI.

import type { LicenseDef, LicenseClass, ScenarioScopeValueDef } from "../types"
import { COUNTRIES } from "./countries"
import { GB_FILES, GB_LICENSES } from "./geoboundaries_data"

/** alpha-3 -> English name (from the Natural Earth list, else geoBoundaries' English name; other languages come from language packs' texts[locale].countries) */
const NAMES = new Map(COUNTRIES.map(c => [c[1], c[3]]))

/** License per value (country): original source and license (geoBoundaries wording as is, with the note in parentheses if any) */
const licenseOf = (file: (typeof GB_FILES)[number]): LicenseDef => {
    const [, , index, source, url, year] = file
    const [name, licenseClass, detail] = GB_LICENSES[index]
    return {
        licenseClass: licenseClass as LicenseClass,
        license: detail && detail !== name ? `${name}（${detail}）` : name,
        attribution: [source || "geoBoundaries", year].filter(Boolean).join(", "),
        ...(url ? { url } : {}),
    }
}

/** Countries that have files for that level (ADM0 to ADM4). The value is alpha-3 (enters {country} in the URL). */
export const GbCountryValues = (level: number): ScenarioScopeValueDef[] => GB_FILES.filter(f => f[1] === level).map(f => {
    const en = NAMES.get(f[0]) ?? f[7]
    return { value: f[0], label: { en_US: en }, license: licenseOf(f), approxBytes: f[6] }
})
