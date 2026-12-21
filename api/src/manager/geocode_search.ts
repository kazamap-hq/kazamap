import { Client, RollbackAndRelease } from "kazamap-shared/helpers/db"
import { ParseCoordinateQuery } from "kazamap-shared/helpers/coordinate_query"
import { GEOCODE_ADDRESS_MAX, GeocoderFor } from "kazamap-shared/ingest/geocode"
import { Localized, MasterEntries } from "kazamap-shared/plugin/registry"
import { EnsureRegionMasters, LoadedMasterVersion, MasterChildren, MasterPlaceOutline, SearchMasterPlaces } from "@src/manager/region_masters"
import { BuiltPlaceChildren, BuiltPlacesUnderChecker, SearchBuiltPlaces } from "@src/manager/geocode_places"

// Map search box: the body of GET /geocode/search. Addresses are never sent outside (only the api and the DB).
//
// The input is looked up in three ways and the matches are returned in order (at most SEARCH_LIMIT):
//   1. Latitude and longitude (ParseCoordinateQuery). If it parses, only that is returned.
//   2. Town blocks and lot numbers built with "build" (geocode_places; nothing when not built; read with the api connection, so independent of the effective role).
//   3. Names in the region master (standard; down to municipalities, states and counties without any import): SearchMasterPlaces. 1-2 characters match by prefix, 3 or more by substring.
// Reference data the user imported (fixed table names such as jp_abr_towns) is not used for search: it only works with fixed names and would confuse users.
// Result order: built town blocks, then master (within the master, stronger matches first; the first stage uses name matches only. lng and lat are only in the endpoint and are not used for ordering yet).

/** Maximum number of results returned. */
export const SEARCH_LIMIT = 10
/** Maximum input length (same as the maximum address length). */
export const SEARCH_QUERY_MAX = GEOCODE_ADDRESS_MAX

export interface GeocodeSearchResult {
    /** Origin: coordinate (latitude/longitude), place (town block or lot number built with "build"), master (region master). */
    kind: "coordinate" | "place" | "master"
    label: string
    /** Precision: id of the geocoder or master level. "point" for latitude/longitude. */
    level: string
    /** Display name of the precision (the level label in the locale; omitted for latitude/longitude or when the level has no definition). */
    level_label?: string
    /** Built town block results only: coarseness of the level (decides the zoom to fit; GEOCODE_RANKS). */
    rank?: string
    lng: number
    lat: number
    /** [west, south, east, north] (the extent to fit; a point when absent). */
    bbox: [number, number, number, number] | null
    /** Master results only: master id and code (passed to GET /geocode/outline; together with level they identify one row). */
    master?: string
    code?: string
}

export interface GeocodeSearchOptions {
    /** Locale of names (e.g. ja_JP). When absent the pack's recommended one; a locale with no names falls back to one that has them. */
    locale?: string
    /** Map center (for a bonus in the second-stage ordering; not used yet). */
    center?: { lng: number, lat: number }
}

const recommendedLocale = (masterId: string): string | undefined =>
    MasterEntries().find(e => e.def.id === masterId)?.pack.manifest.recommended?.locale

/** Looks up by names of town blocks and lot numbers built with "build" (empty when not built). */
const searchBuilt = async (q: string, opts: GeocodeSearchOptions): Promise<GeocodeSearchResult[]> => {
    const found = await SearchBuiltPlaces(q, SEARCH_LIMIT)
    const locale = opts.locale ?? "en_US"
    return found.map(p => {
        const def = GeocoderFor(p.geocoder)?.levels.find(l => l.id === p.level)
        return { kind: "place" as const, label: p.name, level: p.level, level_label: def ? Localized(def.label, locale) || undefined : undefined, rank: def?.rank, lng: p.lng, lat: p.lat, bbox: null }
    })
}

/** Looks up by region master names. */
const searchMasters = async (q: string, opts: GeocodeSearchOptions): Promise<GeocodeSearchResult[]> => {
    const entries = MasterEntries()
    if (entries.length === 0) { return [] }
    await EnsureRegionMasters()
    const client = await Client(true)
    try {
        const out: GeocodeSearchResult[] = []
        for (const { def } of entries) {
            if (out.length >= SEARCH_LIMIT || !await LoadedMasterVersion(def.id, client)) { continue }
            const found = await SearchMasterPlaces(def.id, q, opts.locale ?? recommendedLocale(def.id) ?? "en_US", SEARCH_LIMIT - out.length, client)
            out.push(...found.map(p => ({ kind: "master" as const, label: p.label, level: p.level, level_label: Localized(def.levels.find(l => l.id === p.level)?.label, opts.locale ?? recommendedLocale(def.id) ?? "en_US") || undefined, lng: p.lng, lat: p.lat, bbox: p.bbox, master: p.master, code: p.code })))
        }
        return out
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Outline of the chosen master region (GeoJSON geometry; null when absent). The caller limits the input length. */
export const SearchOutline = async (master: string, level: string, code: string): Promise<unknown | null> => {
    if (!MasterEntries().some(e => e.def.id === master)) { return null }
    await EnsureRegionMasters()
    const client = await Client(true)
    try {
        const g = await MasterPlaceOutline(master, level, code, client)
        return g ? JSON.parse(g) : null
    } finally {
        await RollbackAndRelease(client)
    }
}

/** Whether name search is enabled (currently disabled; the implementation is kept. Only golden enables it with SetNameSearchEnabled). */
let NAME_SEARCH_ENABLED = false
export const SetNameSearchEnabled = (enabled: boolean): void => { NAME_SEARCH_ENABLED = enabled }

/** Search box input -> candidates (at most SEARCH_LIMIT). Empty for input that is too long or empty. */
export const SearchPlaces = async (raw: string, opts: GeocodeSearchOptions): Promise<GeocodeSearchResult[]> => {
    const q = raw.trim()
    if (!q || q.length > SEARCH_QUERY_MAX) { return [] }
    const point = ParseCoordinateQuery(q)
    if (point) { return [{ kind: "coordinate", label: `${point.lat}, ${point.lng}`, level: "point", lng: point.lng, lat: point.lat, bbox: null }] }
    // Name search (town blocks, master, readings) is a future feature: gappy input that skips counties and oaza is hard for an RDB search alone. Only coordinate input works now
    if (!NAME_SEARCH_ENABLED) { return [] }
    const built = await searchBuilt(q, opts)
    const masters = await searchMasters(q, opts)
    // Coarse levels such as municipalities (master) first, town blocks after. Identical names are merged (keep the earlier one: a municipality's town block has the same name as the master, so the master with a retrievable outline stays)
    const seen = new Set<string>()
    return [...masters, ...built].filter(r => !seen.has(r.label) && seen.add(r.label)).slice(0, SEARCH_LIMIT)
}

/**
 * After startup, builds the in-memory search indexes (master names, town blocks) up front. The first search takes about 11 seconds (dev), so this moves it behind startup.
 * Master indexes are per locale, so only the pack's recommended locale is built (others are built at the first search). Does nothing before setup or when the DB is unreachable.
 */
export const WarmSearchIndexes = async (): Promise<void> => {
    try {
        const entries = MasterEntries()
        if (entries.length > 0) {
            await EnsureRegionMasters()
            const client = await Client(true)
            try {
                for (const { def } of entries) {
                    if (await LoadedMasterVersion(def.id, client)) { await SearchMasterPlaces(def.id, "warm", recommendedLocale(def.id) ?? "en_US", 1, client) }
                }
            } finally {
                await RollbackAndRelease(client)
            }
        }
        await SearchBuiltPlaces("warm", 1)
    } catch (e) {
        console.info("[GEOCODE_SEARCH]", "skipped warming the search indexes", (e as Error)?.message)
    }
}

// ------------------------------------------------------------------ tree (browsing from the upper levels down)

/** One row of the tree. label is only its own name; full is the name joined with its ancestors (for the map and for display after selection). */
export interface GeocodeTreeNode {
    kind: "master" | "place"
    master?: string
    level: string
    level_label?: string
    /** Coarseness of the precision (used for the zoom that fits point-only rows). */
    rank?: string
    code: string
    label: string
    full: string
    lng: number
    lat: number
    bbox: [number, number, number, number] | null
    /** Whether it can be drilled into (a lower level exists; built town blocks appear under municipalities and wards). */
    has_children: boolean
}

export interface GeocodeTreeResult {
    rows: GeocodeTreeNode[]
    /** Whether the results were cut because the count exceeds TREE_LIMIT (prompts narrowing). */
    more: boolean
}

/** Maximum number returned at once (town blocks can reach thousands per municipality). */
export const TREE_LIMIT = 1000

/**
 * Returns the children of the tree. With neither master nor code, the top level of every active region master (prefectures for Japan, states for the US).
 * With master and code, the rows under that row (the master's lower level, else built town blocks). filter narrows by substring of own name.
 */
export const GeocodeTree = async (master: string | null, code: string | null, filter: string, locale: string): Promise<GeocodeTreeResult> => {
    const entries = MasterEntries().filter(e => !master || e.def.id === master)
    if (entries.length === 0) { return { rows: [], more: false } }
    await EnsureRegionMasters()
    const client = await Client(true)
    const rows: GeocodeTreeNode[] = []
    let more = false
    try {
        const underBuilt = await BuiltPlacesUnderChecker()
        for (const { def } of entries) {
            if (!await LoadedMasterVersion(def.id, client)) { continue }
            const loc = locale || recommendedLocale(def.id) || "en_US"
            const children = await MasterChildren(def.id, code, filter.slice(0, SEARCH_QUERY_MAX), loc, client)
            // Town blocks attach only to rows with no lower master level (a prefecture code prefix matches every town block; municipalities and wards are the leaves)
            const leaf = !!code && master === def.id && (await MasterChildren(def.id, code, "", loc, client))?.length === 0
            for (const n of children ?? []) {
                const lv = def.levels.find(l => l.id === n.level)
                rows.push({
                    kind: "master", master: n.master, level: n.level, level_label: Localized(lv?.label, loc) || undefined,
                    code: n.code, label: n.own, full: n.label, lng: n.lng, lat: n.lat, bbox: n.bbox, has_children: n.hasChildren || underBuilt(n.code),
                })
            }
            // Town blocks attach under master rows (only when code is given; not shown at the top level)
            if (leaf) {
                const built = await BuiltPlaceChildren(code, filter.slice(0, SEARCH_QUERY_MAX), TREE_LIMIT)
                more = built.more
                for (const p of built.rows) {
                    const level = GeocoderFor(p.geocoder)?.levels.find(l => l.id === p.level)
                    rows.push({
                        kind: "place", level: p.level, level_label: level ? Localized(level.label, loc) || undefined : undefined, rank: level?.rank,
                        code: p.code, label: p.own, full: p.name, lng: p.lng, lat: p.lat, bbox: null, has_children: false,
                    })
                }
            }
        }
    } finally {
        await RollbackAndRelease(client)
    }
    return { rows: rows.slice(0, TREE_LIMIT), more: more || rows.length > TREE_LIMIT }
}
