// Overlays language pack translations of country and region names (texts[locale].countries and regions) onto the display names of world-wide scope values
// (countries or regions, building footprint tiles). Core display names are English only. Names are looked up by ISO 3166-1 alpha-3 (Natural Earth scope values are alpha-2, so they are converted).
import type { RegionPack, ScenarioDef, ScenarioScopeValueDef } from "../types"
import { Alpha3OfAlpha2, RegionCountryAlpha3 } from "./regions"

/** Country and region name translations of one locale */
export interface GlobalPlaceTexts {
    locale: string
    /** alpha-3 -> name */
    countries: Record<string, string>
    /** Region name (RegionName) of non-country regions -> name */
    regions: Record<string, string>
}

/** Value of the country scope (alpha-2 or alpha-3) -> alpha-3 */
const alpha3Of = (value: string): string | null => value.length === 2 ? Alpha3OfAlpha2(value) : value.length === 3 ? value : null

const lookup = (table: Record<string, string>, key: string | null): string | null =>
    key !== null && Object.hasOwn(table, key) && typeof table[key] === "string" ? table[key] : null

/** Translated name of a region name (a country name for countries, the region-name table otherwise) */
const regionName = (t: GlobalPlaceTexts, region: string): string | null =>
    lookup(t.countries, RegionCountryAlpha3(region)) ?? lookup(t.regions, region)

/** Translated display name of a value (null if none) */
const valueText = (scenarioId: string, scopeId: string, v: ScenarioScopeValueDef, t: GlobalPlaceTexts): string | null => {
    if (scopeId === "country") { return lookup(t.countries, alpha3Of(v.value)) }
    // Microsoft building footprint tile: "region name quadkey"
    if (scenarioId === "global.microsoft.buildings" && scopeId === "tile" && v.parts?.region && v.parts.quadkey) {
        const name = regionName(t, v.parts.region)
        return name ? `${name} ${v.parts.quadkey}` : null
    }
    return null
}

const translateValues = (scenarioId: string, scopeId: string, values: ScenarioScopeValueDef[], texts: readonly GlobalPlaceTexts[]): ScenarioScopeValueDef[] => {
    let changed = false
    const out = values.map(v => {
        let label = v.label
        for (const t of texts) {
            if (label[t.locale] !== undefined) { continue }
            const text = valueText(scenarioId, scopeId, v, t)
            if (text !== null) { label = { ...label, [t.locale]: text } }
        }
        if (label === v.label) { return v }
        changed = true
        return { ...v, label }
    })
    return changed ? out : values
}

/** Overlays country and region name translations onto the display names of world-wide scope values (returns the same object when nothing changes). */
export const TranslateGlobalPlaces = (pack: RegionPack, texts: readonly GlobalPlaceTexts[]): RegionPack => {
    if (!texts.length || !pack.scenarios) { return pack }
    let changed = false
    const scenarios = pack.scenarios.map((p): ScenarioDef => {
        const scopes = p.acquire?.scopes
        if (!scopes?.some(s => s.values?.length)) { return p }
        const next = scopes.map(s => s.values?.length ? (() => {
            const values = translateValues(p.id, s.id, s.values, texts)
            return values === s.values ? s : { ...s, values }
        })() : s)
        if (next.every((s, i) => s === scopes[i])) { return p }
        changed = true
        return { ...p, acquire: { ...p.acquire!, scopes: next } }
    })
    return changed ? { ...pack, scenarios } : pack
}
