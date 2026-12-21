// Country list of HDX COD-AB (data file lists for the scopes). Read only by the api (via scope_data.ts); not bundled into the web UI.

import type { LicenseDef, LicenseClass, ScenarioScopeValueDef } from "../types"
import { CODAB_FILES, CODAB_LICENSES } from "./codab_data"
import { COUNTRIES } from "./countries"

/** alpha-3 -> English name (from the Natural Earth list; other languages come from language packs' texts[locale].countries) */
const NAMES = new Map(COUNTRIES.map(c => [c[1], c[3]]))

/** License per value (country): HDX wording, original source, producing organization */
const licenseOf = (file: (typeof CODAB_FILES)[number]): LicenseDef => {
    const [, , , , index, source, contributor, version, updated] = file
    const [name, licenseClass, url] = CODAB_LICENSES[index]
    return {
        licenseClass: licenseClass as LicenseClass,
        license: name,
        attribution: [source, contributor, `OCHA COD-AB ${version}`, updated].filter(Boolean).join("; "),
        ...(url ? { url } : {}),
    }
}

/** Countries that have that level (admin0 and below). The value is alpha-3; parts are the lowercase alpha-3 (iso) and the HDX resource UUID (resource). */
export const CodabCountryValues = (level: number): ScenarioScopeValueDef[] => CODAB_FILES.filter(f => f[2] >= level).map(f => {
    const en = NAMES.get(f[0]) ?? f[0]
    return { value: f[0], label: { en_US: en }, license: licenseOf(f), approxBytes: f[3], parts: { iso: f[0].toLowerCase(), resource: f[1] } }
})

/** Lowest level and version (the newest update date; see summary.ts) */
export const CODAB_MAX_LEVEL_OF_DATA = Math.max(...CODAB_FILES.map(f => f[2]))
export const CODAB_VERSION_OF_DATA = [...new Set(CODAB_FILES.map(f => f[8]))].sort().at(-1) ?? ""
