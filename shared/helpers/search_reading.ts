/**
 * "Reading" search for the map search box. The API's name index (town blocks, master data) and the input check use the same code
 * (so the way the index is built and the way it is queried cannot drift apart).
 *
 * The normalization is supplied by language packs (reading of RegionPack; for ja_jp: kana -> full-width katakana). If several packs have one,
 * only the first by rank is used. If no pack has one, reading search is off: key is "" (readings in the index are empty) and the input is never a reading (lookup by name only)
 */
import { LanguageDefsWithPackOf, Packs } from "../plugin/registry"
import type { SearchReadingDef } from "../plugin/types"

const readingOf = (): SearchReadingDef | null => LanguageDefsWithPackOf(p => p.reading ? [p.reading] : [])[0]?.def ?? null

/**
 * The pack and version that supply the reading normalization ("ja_jp@0.1.0"; null if none). Anything that stores readings in an index (town block and lot number indexes) must be rebuilt when this changes
 * (the normalization can change with the pack version, so keys from an old normalization must not be kept)
 */
export const SearchReadingVersion = (): string | null => {
    const pack = LanguageDefsWithPackOf(p => p.reading ? [p.reading] : [])[0]?.pack
    const version = pack ? Packs().find(p => p.manifest.id === pack)?.manifest.version : undefined
    return pack ? `${pack}@${version ?? "?"}` : null
}

/** The search reading (normalized form). "" if there is no normalization or the value is empty */
export const SearchReadingKey = (s: string): string => {
    const reading = readingOf()
    if (!reading || !s) { return "" }
    const key = reading.key(s)
    return typeof key === "string" ? key : ""
}

/** Whether the input is written only in readings. Only when true is the reading index also queried (always false without a normalization) */
export const IsReadingQuery = (s: string): boolean => {
    const reading = readingOf()
    return !!reading && !!s && reading.isReading(s) === true
}
