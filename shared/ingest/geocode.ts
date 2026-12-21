// Core of address to coordinates (geocode of the Plan's geometry).
//
// A geocoder is the GeocoderDef of a region pack (for Japan, jp.abr of the jp pack: Address Base Registry (ABR)).
// The pack declares how an address is split (JS) and the steps that look up coordinates. The API (manager/ingest/geocode.ts) builds SQL from
// the step declarations and creates pg_temp.kz_geocode.
// This file only looks things up in the registry (order of the precision levels, display names, aliases, guessing). Must not depend on Node APIs.
//
// The precision (value of the geocode_level column in the user's data) is the id of a step (such as jp.pref, namespaced).
// Older values of a pack (such as pref) are read through the aliases of the step.
// Steps have a common coarseness (GEOCODE_RANKS); it decides which steps (down to prefecture and municipality) go into the list of addresses that could not be looked up.

import { ExtensionPackInstalled, GeocodeLevelOf, GeocoderOf, Geocoders, Localized } from "../plugin/registry"
import { GEOCODE_RANKS, type GeocodeRank, type GeocoderDef } from "../plugin/types"

export { GEOCODE_RANKS, type GeocodeRank } from "../plugin/types"

/** The address is not empty but matched no step (NULL if empty). Common to all geocoders */
export const GEOCODE_UNKNOWN = "unknown"
/** Value of the precision column (a step id of the geocoder, or unknown) */
export type GeocodeResultLevel = string

/** Default names of the result columns */
export const GEOCODE_LEVEL_COLUMN = "geocode_level"
export const GEOCODE_ADDRESS_COLUMN = "geocode_address"

/**
 * Columns the Plan geocode adds besides the point (precision and the matched address). Omitted means the default name, null means do not add
 * (same defaults as level_column and address_column of the Plan). The web UI ExistingColumnsDiff, which compares columns with an existing table,
 * counts them as columns on the import side.
 */
export const GeocodeResultColumns = (g: { level_column?: string | null, address_column?: string | null }): string[] =>
    [g.level_column === undefined ? GEOCODE_LEVEL_COLUMN : g.level_column, g.address_column === undefined ? GEOCODE_ADDRESS_COLUMN : g.address_column]
        .filter((n): n is string => n !== null)

/** Maximum length of an address (splitting receives up to twice this; a pack may cut further) */
export const GEOCODE_ADDRESS_MAX = 256

/** Coarseness included in the list (report) of addresses that could not be looked up: addresses that matched nothing and those that matched only down to prefecture or municipality. These are candidates to fix */
export const GEOCODE_REPORT_RANKS: GeocodeRank[] = ["admin1", "admin2"]

/** Geocoder used when the Plan omits geocoder (the first registered). null if there is none */
export const DefaultGeocoder = (): GeocoderDef | null => Geocoders()[0] ?? null

/** The geocoder (ID or alias; the default if omitted). null if it is not in this build */
export const GeocoderFor = (id: string | null | undefined): GeocoderDef | null => id ? GeocoderOf(id) : DefaultGeocoder()

/** Display name of a geocoder. Without an extension pack, the standard name (standardLabel) is used */
export const GeocoderLabel = (geocoder: GeocoderDef, locale: string): string =>
    Localized((ExtensionPackInstalled() ? null : geocoder.standardLabel) ?? geocoder.label, locale)

/** Order of the precision values (coarse, then fine, then unknown; the order for counting and display) */
export const GeocodeResultLevels = (geocoder: GeocoderDef): GeocodeResultLevel[] => [...geocoder.levels.map(l => l.id), GEOCODE_UNKNOWN]

/** Display names of the coarse steps (GEOCODE_REPORT_RANKS), such as prefecture and municipality, or state. Used for the "matched only down to ..." text on the screen. They differ by region, so they are not hard-coded */
export const GeocodeCoarseLevelLabels = (geocoder: GeocoderDef | null | undefined, locale: string): string[] =>
    (geocoder?.levels ?? []).filter(l => GEOCODE_REPORT_RANKS.includes(l.rank)).map(l => Localized(l.label, locale))

/** Precisions included in the list of addresses that could not be looked up (unknown, then the coarse steps) */
export const GeocodeReportLevels = (geocoder: GeocoderDef): GeocodeResultLevel[] =>
    [GEOCODE_UNKNOWN, ...geocoder.levels.filter(l => GEOCODE_REPORT_RANKS.includes(l.rank)).map(l => l.id)]

/**
 * Precisions coarser than every step that uses reference data (of the given references kinds): the precision of addresses that matched none of that reference data.
 * The screen advises adding the area and importing again. Steps whose precision is decided by a split field are ignored. Empty if no step uses reference data.
 */
export const GeocodeLevelsBelow = (geocoder: GeocoderDef, references: string[]): Set<GeocodeResultLevel> => {
    const rankOf = (level: string) => GEOCODE_RANKS.indexOf(geocoder.levels.find(l => l.id === level)?.rank ?? "address")
    const ranks = geocoder.steps.filter(s => references.includes(s.reference) && typeof s.level === "string").map(s => rankOf(s.level as string))
    if (ranks.length === 0) { return new Set() }
    const top = Math.min(...ranks)
    return new Set(geocoder.levels.filter(l => GEOCODE_RANKS.indexOf(l.rank) < top).map(l => l.id))
}

/** Maps an older value of a pack (such as pref) to the current step id (used when reading a saved imports.summary). Unknown values are returned as they are */
export const CanonicalGeocodeLevel = (level: string): string => GeocodeLevelOf(level)?.id ?? level

/** Display name of a precision (for unknown and unknown steps, the caller supplies the text, or the value itself is used) */
export const GeocodeLevelLabel = (level: string, locale: string, unknown: string): string => {
    if (level === GEOCODE_UNKNOWN) { return unknown }
    const def = GeocodeLevelOf(level)
    return def ? Localized(def.label, locale) : level
}

/** Whether the column looks like addresses (the guess for geocode: any registered geocoder takes it as addresses; no guess without a geocoder) */
export const LooksLikeAddressColumn = (name: string, values: (string | null)[]): boolean => AddressGeocoderOf(name, values) !== null

/** The geocoder that took the column as addresses (the first in registration order; for US addresses, us.tiger). null if none */
export const AddressGeocoderOf = (name: string, values: (string | null)[]): GeocoderDef | null =>
    Geocoders().find(g => g.looksLike?.(name, values) ?? false) ?? null

/**
 * Merges row counts per precision (imports.summary.geocode.levels; saved records keep older pack values) into the current step ids, and orders them
 * by step (geocoder registration order, coarse to fine), then unknown values, then unknown (for display).
 */
export const OrderedGeocodeLevels = (levels: Partial<Record<string, number>>): [string, number][] => {
    const order = Geocoders().flatMap(g => g.levels.map(l => l.id))
    const merged = new Map<string, number>()
    for (const [level, n] of Object.entries(levels)) {
        if (!n) { continue }
        const id = CanonicalGeocodeLevel(level)
        merged.set(id, (merged.get(id) ?? 0) + n)
    }
    const rank = (id: string) => id === GEOCODE_UNKNOWN ? Infinity : order.includes(id) ? order.indexOf(id) : order.length
    return [...merged].sort((a, b) => rank(a[0]) - rank(b[0]))
}
