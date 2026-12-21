// Applies column presets (the definitions live in region packs, e.g. National Land Numerical Information (Kokudo Suchi Joho) of the jp pack).
// Finds the presets that fit the column names of the user's file, assigns column names, and adds a name column (lookups)
// to columns that have a code table.
// Must not depend on Node APIs.

import { ColumnPresets } from "../plugin/registry"
import type { ColumnPresetDef } from "../plugin/types"
import type { ImportLookupInput } from "../types/import"

const withUnit = (label: string, unit: string | undefined) => unit ? `${label}（${unit}）` : label

/**
 * Short name for the header of the table view: drops the trailing parenthesized description of label and appends the unit in
 * parentheses if there is one. E.g. "Area (size of the region)" becomes "Area", and "Area" with unit km2 becomes "Area (km2)".
 */
export const ColumnPresetHeader = (c: { label: string, unit?: string }): string =>
    withUnit(c.label.replace(/\s*[（(][^（）()]*[）)]\s*$/, "") || c.label, c.unit)

/** Source column name to preset column (null if none). label is the full text with the unit, header is the short name for headings */
export const ColumnPresetColumnOf = (preset: ColumnPresetDef, source: string): { name: string, label: string, header: string, codes?: Record<string, string>, code?: boolean } | null => {
    const c = preset.columns.find(c => c.source.toLowerCase() === source.toLowerCase())
    if (c) { return { name: c.name, label: withUnit(c.label, c.unit), header: ColumnPresetHeader(c), codes: c.codes, code: c.code } }
    for (const p of preset.patterns ?? []) {
        const m = p.re.exec(source)
        if (m) {
            const label = p.label.replace("$1", m[1])
            return { name: p.name.replace("$1", m[1]), label: withUnit(label, p.unit), header: ColumnPresetHeader({ label, unit: p.unit }), codes: p.codes, code: p.code }
        }
    }
    return null
}

/** Name of a code column to the name of its name column (administrator_code -> administrator_name, school_type -> school_type_name) */
const lookupNameOf = (name: string) => `${name.replace(/_code$/, "")}_name`

/** Builds the Plan lookups from the code tables of a preset (only columns that have one). label is "<preset id>:<source column name>" */
export const ColumnPresetLookupsOf = (preset: ColumnPresetDef, sources: string[]): ImportLookupInput[] =>
    sources.flatMap(source => {
        const c = ColumnPresetColumnOf(preset, source)
        return c?.codes ? [{ source, name: lookupNameOf(c.name), values: { ...c.codes }, label: `${preset.id}:${source}` }] : []
    })

/** Whether a preset marks the column as a code column (kept as text even if the values are digits; used by the guess in normalize.ts) */
export const IsPresetCodeColumn = (source: string) =>
    ColumnPresets().some(p => { const c = ColumnPresetColumnOf(p, source); return !!c && (!!c.codes || !!c.code) })

/** Presets that fit the list of source column names (at least 2 columns match), best match first */
export const DetectColumnPresets = (sources: string[]): { preset: ColumnPresetDef, matched: number }[] =>
    ColumnPresets()
        .map(preset => ({ preset, matched: sources.filter(s => ColumnPresetColumnOf(preset, s)).length }))
        .filter(r => r.matched >= 2)
        .sort((a, b) => b.matched - a.matched)
