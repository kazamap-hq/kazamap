import _ from "ansuko"
import { IsLocaleKey } from "@_src/locales/keys"
import { BuiltinBasemaps, BuiltinFonts, RegionPacks } from "kazamap-shared/plugin/registry"
import type { AnyObject } from "kazamap-shared/types"
import {
    type BasemapDefinition, BasemapUsable, BBoxView, DEFAULT_GLYPHS, HiddenBasemapIds, IsBasemapOverlay, MAP_PURPOSES, type MapConfig, type MapPurpose, type MapSettings, type MapView, ResolveBasemapColors, WithBasemapHidden,
} from "kazamap-shared/types/map"

// Initial values for the countries or regions (regions.tsx) and the map settings (map.tsx) of setup. Kept apart from the components for Fast Refresh.
// From the recommendations of the selected region packs (recommended in kazamap-plugin.json) it fills regions, the default language and the map defaults together.
// It also holds the operations on the basemap list of the map section (built-ins, overrides and added definitions).

/**
 * Keys of app.yaml that are shown in the separate "Countries or regions and map" section (region_map). They are still saved to app.yaml;
 * the draft holds them under region_map and they go back into app when sent to the API (the API does not know region_map)
 */
export const REGION_MAP_KEYS = ["regions", "default_locale", "map", "map_raster_url"]

/** Splits the region_map keys out of the app values */
export const SplitRegionMap = (app: AnyObject): { app: AnyObject, region_map: AnyObject } =>
    ({ app: _.omit(app, REGION_MAP_KEYS), region_map: _.pick(app, REGION_MAP_KEYS) })

/** Puts region_map of the per-section values (draft values and base) back into app (the body of POST /setup, POST /setup/check and PUT /setup) */
export const FoldRegionMap = (values: AnyObject): AnyObject => _.has(values, "region_map")
    ? { ..._.omit(values, ["region_map"]), app: { ...(values.app as AnyObject | undefined), ...(values.region_map as AnyObject | undefined) } }
    : values

/** Recommendation of the first country or region (the default language is the first one's) */
const recommendedOf = (regions: readonly string[]) => RegionPacks().find(p => p.manifest.id === regions[0])?.manifest.recommended

/**
 * Initial map values: use everything the selected packs and the core built in. The default basemap is the same for light and dark: the first country or region's recommendation if its tone is dark,
 * else the first with tone dark (else the recommendation, else the first). The map is not switched by theme, so shapes stay easy to see (same as the API when omitted). A recommended default font is written too
 * (a font limited to some locales only applies for those locales; see DefaultFontFor)
 */
export const initialMapConfig = (regions: readonly string[]): MapConfig => {
    const recommended = recommendedOf(regions)
    const basemaps = BuiltinBasemaps(regions)
    const fonts = BuiltinFonts(regions)
    const basemap = basemaps.find(b => b.id === recommended?.basemap)
    const id = basemap?.tone === "dark" ? basemap.id : basemaps.find(b => b.tone === "dark")?.id ?? basemap?.id ?? basemaps[0]?.id
    return {
        basemaps: basemaps.map(b => b.id),
        default_basemap: id,
        default_dark_basemap: id,
        fonts: fonts.map(f => f.id),
        ...(fonts.some(f => f.id === recommended?.font) ? { default_font: recommended!.font } : {}),
    }
}

/**
 * Guesses countries or regions from the browser languages (ja -> jp, en-US -> us). A language with a region (en-US) matches the pack with that region id,
 * and a bare language (ja) matches the pack whose recommended language is that language (only when exactly one does). Empty when nothing matches (world-wide only; the user can choose on the screen).
 * A language with a region that did not match is not matched by its bare language (en-GB and en do not give us).
 */
export const GuessRegions = (languages: readonly string[]): string[] => {
    const packs = RegionPacks()
    const missed: string[] = []
    for (const tag of languages) {
        const [language, region] = tag.toLowerCase().split(/[-_]/)
        if (region) {
            const pack = packs.find(p => p.manifest.id === region)
            if (pack) { return [pack.manifest.id] }
            missed.push(language)
            continue
        }
        if (missed.includes(language)) { continue }
        const matched = packs.filter(p => p.manifest.recommended?.locale?.toLowerCase().split(/[-_]/)[0] === language)
        if (matched.length === 1) { return [matched[0].manifest.id] }
    }
    return []
}

/**
 * Puts the countries or regions into the app values: sets regions, and re-sets the first one's recommended default language (only if the screen has that language; otherwise removed) and map.
 * Other keys (cors, anything added in YAML, map.default_view) and added basemap definitions (placed after the list) are kept
 */
export const ApplyRegions = (app: AnyObject, regions: string[]): AnyObject => {
    const locale = recommendedOf(regions)?.locale
    return {
        ..._.omit(app, ["default_locale"]),
        regions,
        ...(IsLocaleKey(locale) ? { default_locale: locale } : {}),
        // The initial view (written in YAML) is kept when the countries or regions change (e.g. the user's own city, independent of the country or region)
        map: withCustomBasemaps({ ...initialMapConfig(regions), ..._.pick((app.map ?? {}) as AnyObject, ["default_view"]) }, (app.map as MapConfig | undefined)?.basemaps, regions),
    }
}

/** Puts the added definitions of the previous map.basemaps back into a map made after choosing again (one with the same id as a built-in of the new selection is dropped) */
const withCustomBasemaps = (map: MapConfig, before: MapConfig["basemaps"], regions: readonly string[]): MapConfig => {
    const builtins = BuiltinBasemaps(regions)
    const customs = (before ?? []).filter(e => IsCustomBasemap(e, builtins.map(b => b.id)))
    return customs.length ? WithBasemaps(map, [...map.basemaps ?? [], ...customs], builtins) : map
}

/** One entry of map.basemaps (a built-in id, an override of a built-in, or an added definition) */
export type BasemapEntry = NonNullable<MapConfig["basemaps"]>[number]

/** Id of an entry */
export const EntryId = (e: BasemapEntry) => typeof e === "string" ? e : e.id

/** Whether it is an added definition (an object that is neither a built-in id nor an override shape; one in override shape with an id that is not built in is a leftover from a build without that pack) */
export const IsCustomBasemap = (e: BasemapEntry, builtinIds: readonly string[]): e is BasemapDefinition =>
    typeof e !== "string" && !builtinIds.includes(e.id) && !IsBasemapOverlay(e)

/** List -> definitions in use (overrides are applied to built-ins; ids not built in and their overrides are skipped; read the same way as resolveBasemap of the API) */
export const ResolvedBasemaps = (entries: readonly BasemapEntry[], builtins: readonly BasemapDefinition[]): BasemapDefinition[] => {
    const builtinIds = builtins.map(b => b.id)
    return entries.flatMap((e): BasemapDefinition[] => {
        // Hidden ones (hidden: true) are not used
        if (typeof e !== "string" && "hidden" in e && e.hidden === true) { return [] }
        const builtin = builtins.find(b => b.id === EntryId(e))
        if (builtin) {
            return [typeof e === "string" ? builtin : { ...builtin, ...e.uses ? { uses: e.uses } : {}, ...e.label ? { label: e.label } : {} }]
        }
        return IsCustomBasemap(e, builtinIds) ? [e] : []
    })
}

/** Ids of basemaps hidden by the app values (the "show in list" of blank basemaps built from the masters) */
export const HiddenBasemapsOf = (app: AnyObject | undefined): string[] => HiddenBasemapIds((app?.map as MapConfig | undefined)?.basemaps)

/**
 * Changes hidden of a basemap in the app values. When map.basemaps is absent (all built-ins are used), the built-in ids are listed first and then written
 * (a list of only { id, hidden: true } would drop all built-ins). When hiding, defaults pointing at it (overall and per use) are removed (back to the API's choice when omitted).
 * WithBasemaps is not used: a built blank basemap shows even when it is not in the list, so re-choosing a default that is not in the list would also drop the built one's default
 */
export const WithHiddenBasemap = (app: AnyObject, id: string, hidden: boolean): AnyObject => {
    const map = (app.map ?? {}) as MapConfig
    const regions = Array.isArray(app.regions) ? app.regions as string[] : []
    const basemaps = WithBasemapHidden(map.basemaps ?? BuiltinBasemaps(regions).map(b => b.id), id, hidden)
    if (!hidden) { return { ...app, map: { ...map, basemaps } } }
    const purposeDefaults = _.pickBy(_.mapValues(map.purpose_defaults ?? {}, d => _.pickBy(d ?? {}, v => v !== id)), d => !_.isEmpty(d))
    return {
        ...app,
        map: {
            ..._.omit(map, ["default_basemap", "default_dark_basemap", "purpose_defaults"]),
            basemaps,
            ...map.default_basemap && map.default_basemap !== id ? { default_basemap: map.default_basemap } : {},
            ...map.default_dark_basemap && map.default_dark_basemap !== id ? { default_dark_basemap: map.default_dark_basemap } : {},
            ...!_.isEmpty(purposeDefaults) ? { purpose_defaults: purposeDefaults } : {},
        },
    }
}

/** Use checks -> uses (all of them means omitted = all uses) */
export const UsesOf = (purposes: readonly MapPurpose[]): MapPurpose[] | undefined =>
    MAP_PURPOSES.every(p => purposes.includes(p)) ? undefined : MAP_PURPOSES.filter(p => purposes.includes(p))

/** Candidate for re-choosing (fallback when current is not in ids) */
const keep = (current: string | undefined, ids: readonly string[], fallback: string | undefined) => current && ids.includes(current) ? current : fallback

/**
 * Changes map.basemaps. If the overall default is no longer in the list it is chosen again (dark: the first with tone dark, else the first; light: the dark one; same as the API when omitted).
 * Defaults per use are dropped when the id is not in the list or can no longer be chosen for that use (the removed use or theme falls back to the overall default)
 */
export const WithBasemaps = (value: MapConfig, entries: BasemapEntry[], builtins: readonly BasemapDefinition[]): MapConfig => {
    const resolved = ResolvedBasemaps(entries, builtins)
    const ids = resolved.map(b => b.id)
    const dark = keep(value.default_dark_basemap, ids, resolved.find(b => b.tone === "dark")?.id ?? ids[0])
    const light = keep(value.default_basemap, ids, dark)
    const usable = (purpose: MapPurpose, id: string | undefined) => !!id && resolved.some(b => b.id === id && BasemapUsable(b, purpose))
    const purposeDefaults = _.pickBy(
        _.mapValues(value.purpose_defaults ?? {}, (d, p) => _.pickBy(d ?? {}, id => usable(p as MapPurpose, id))),
        d => !_.isEmpty(d),
    )
    return {
        ..._.omit(value, ["purpose_defaults"]),
        basemaps: entries,
        default_basemap: light,
        default_dark_basemap: dark,
        ...!_.isEmpty(purposeDefaults) ? { purpose_defaults: purposeDefaults } : {},
    }
}

/** Id from a name (alphanumerics and _; "basemap" when nothing remains, e.g. a name of only Japanese characters). _2, _3, ... is appended when taken */
export const NewBasemapId = (name: string, taken: readonly string[]): string => {
    const base = name.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "basemap"
    let id = base
    for (let n = 2; taken.includes(id); n++) { id = `${base}_${n}` }
    return id
}

/** Hosts outside the same origin that the definition fetches from (same-origin paths are not included). Shown in the list and the preview so the user allows them knowingly */
export const BasemapHosts = (def: Pick<BasemapDefinition, "type" | "tiles" | "url">): string[] =>
    _.uniq((def.type === "raster" ? def.tiles ?? [] : _.compact([def.url])).flatMap(u => {
        try {
            return /^https?:\/\//i.test(u) ? [new URL(u).host] : []
        } catch {
            return []
        }
    }))

/**
 * Map settings of the preview (instead of GET /system/map, which is not available before sign-in). The view is the recommended extent when exactly one country or region is selected (same as the API when omitted; world-wide for several).
 * With a minimum zoom, the center of that extent is shown at that zoom (when the zoom that fits the whole extent is below the minimum zoom, a raster shows nothing)
 */
export const PreviewMapSettings = (def: BasemapDefinition, regions: readonly string[]): MapSettings => {
    const manifest = regions.length === 1 ? RegionPacks().find(p => p.manifest.id === regions[0])?.manifest : undefined
    const bbox = manifest?.recommended?.view ?? manifest?.bbox
    const view = ((): MapView | null => {
        if (!bbox) { return def.minzoom ? { center: [0, 0], zoom: def.minzoom } : null }
        if (!def.minzoom) { return BBoxView(bbox) }
        const [w, s, east, n] = BBoxView(bbox).bbox
        const lon = (w + east) / 2
        return { center: [lon > 180 ? lon - 360 : lon, (s + n) / 2], zoom: def.minzoom }
    })()
    const pick = { light: def.id, dark: def.id }
    return {
        tile_server_endpoint: "/tiles",
        basemaps: [ResolveBasemapColors(def)],
        default_basemap: def.id,
        default_dark_basemap: def.id,
        purpose_defaults: Object.fromEntries(MAP_PURPOSES.map(p => [p, pick])) as MapSettings["purpose_defaults"],
        glyphs: DEFAULT_GLYPHS,
        fonts: BuiltinFonts(regions),
        default_font: null,
        default_view: view,
    }
}
