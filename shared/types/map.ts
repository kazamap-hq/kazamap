// Map settings (basemaps, fonts, default view). Overridden by map in app.yaml.

/** The definitions of basemaps and fonts, and the purposes, are part of the region pack contract (packs add them in the same shape; see plugin-api/index.ts) */
export type { BasemapColors, BasemapDefinition, BasemapTone, FontDefinition, MapPurpose } from "../plugin/types"
export { BASEMAP_TONES, MAP_PURPOSES } from "../plugin/types"
import { BASEMAP_TONES, MAP_PURPOSES, type BasemapColors, type BasemapDefinition, type BasemapTone, type FontDefinition, type MapPurpose } from "../plugin/types"
import { z } from "zod"
import { FitBoundsOf, ParseLonLatBoxes, SplitBBox } from "../helpers/lonlat_box"

const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors'

/**
 * Built-in basemaps of the core (those of region packs are added by BuiltinBasemaps in plugin/registry.ts). In app.yaml, map.basemaps picks them by listing ids, or adds whole definitions.
 * OpenFreeMap comes first (no key needed, commercial use allowed, no request limit). The default is the first one whose tone is dark, so without a region pack recommendation it is
 * openfreemap_dark (ResolveMapSettings in the API, initialMapConfig in the setup). OpenFreeMap has no SLA and may stop without notice (terms: https://openfreemap.org/tos/).
 * The standard OSM tiles cannot be used for heavy traffic under their usage policy (https://operations.osmfoundation.org/policies/tiles/), so they are placed later.
 * For production with many users, replace them with your own tiles or the definition of a contracted service.
 */
export const BUILTIN_BASEMAPS: BasemapDefinition[] = [
    // OpenFreeMap (https://openfreemap.org; OSM vector tiles in the OpenMapTiles schema). The style URLs are the five official ones (3D is not included).
    // The attribution comes from the style's source (TileJSON of https://tiles.openfreemap.org/planet) and shows on the screen automatically (same as GSI vector tiles).
    // Label fonts are Noto Sans Regular, Bold and Italic. Regular and Bold use the bundled noto_sans; Italic is not bundled, so it is fetched from OpenFreeMap's glyphs
    // by remapping glyphs (GlyphRouter in the web UI). The low-zoom shading (a Natural Earth raster) is also inside the style.
    {
        id: "openfreemap_positron",
        label: { en_US: "OpenFreeMap Positron" },
        type: "style",
        url: "https://tiles.openfreemap.org/styles/positron",
    },
    {
        id: "openfreemap_liberty",
        label: { en_US: "OpenFreeMap Liberty" },
        type: "style",
        url: "https://tiles.openfreemap.org/styles/liberty",
    },
    {
        id: "openfreemap_bright",
        label: { en_US: "OpenFreeMap Bright" },
        type: "style",
        url: "https://tiles.openfreemap.org/styles/bright",
    },
    {
        // Default when no region pack recommends one (the first with tone dark, so it is placed before fiord)
        id: "openfreemap_dark",
        label: { en_US: "OpenFreeMap Dark" },
        type: "style",
        url: "https://tiles.openfreemap.org/styles/dark",
        tone: "dark",
    },
    {
        // Dark navy map (background #45516E)
        id: "openfreemap_fiord",
        label: { en_US: "OpenFreeMap Fiord" },
        type: "style",
        url: "https://tiles.openfreemap.org/styles/fiord",
        tone: "dark",
    },
    {
        id: "osm",
        label: { en_US: "OpenStreetMap" },
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 19,
        attribution: OSM_ATTRIBUTION,
    },
    {
        id: "osm_dark",
        label: { en_US: "OpenStreetMap (dark)" },
        type: "raster",
        tiles: ["https://tile.openstreetmap.org/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 19,
        attribution: OSM_ATTRIBUTION,
        invert: true,
        tone: "dark",
    },
    {
        // World-wide satellite imagery (EOX Sentinel-2 cloudless; 10 m resolution, so up to z14). Only the 2016 layer (CC BY 4.0) can be embedded free of charge for commercial use
        // (2018 and later are CC BY-NC-SA 4.0 and need a contract for commercial use). The public service has no SLA and has fair-use terms (https://cloudless.eox.at/documentation/faq).
        id: "s2cloudless_2016",
        label: { en_US: "Satellite (Sentinel-2 cloudless 2016)" },
        type: "raster",
        tiles: ["https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/g/{z}/{y}/{x}.jpg"],
        tileSize: 256,
        maxzoom: 14,
        tone: "imagery",
        attribution: '<a href="https://cloudless.eox.at" target="_blank" rel="noopener">EOxCloudless</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2016 &amp; 2017)',
    },
]

/** Highlight colors with every field filled in (returned by GET /system/map) */
export type MapColors = Required<BasemapColors>

/**
 * kazamap's built-in highlight colors per tone. A starting point: compare them on real basemaps and adjust if needed.
 * The palette is from tableau10 without the leading blue and the colors close to light blue (they sink into dark backgrounds and look like the pale sea).
 * Light puts yellow last (hard to read on whitish maps). Dark uses bright light blue instead of yellow (yellow is hard to tell from the active color; bright light blue does not sink into a dark background).
 * Imagery uses other vivid colors for the palette and a mid gray for the edge (calm colors get lost in photos, and a strong edge eats into the fill). Purple becomes yellow-green because it is hard to tell from magenta. fill_opacity is the fill opacity.
 */
export const DEFAULT_MAP_COLORS: Record<BasemapTone, MapColors> = {
    dark: { active: "#FFD60A", palette: ["#F28E2B", "#E15759", "#B07AA1", "#FF9DA7", "#59A14F", "#4DD0E1"], halo: "#FFFFFF", fill_opacity: 0.25 },
    light: { active: "#D6008F", palette: ["#F28E2B", "#E15759", "#B07AA1", "#FF9DA7", "#59A14F", "#EDC948"], halo: "#333333", fill_opacity: 0.25 },
    imagery: { active: "#FFE600", palette: ["#FF1744", "#00E5FF", "#FF00E5", "#FF9100", "#76FF03", "#FF80AB"], halo: "#606060", fill_opacity: 0.25 },
}

/** Tone of a definition (light when omitted) */
export const BasemapToneOf = (b: Pick<BasemapDefinition, "tone">): BasemapTone => b.tone ?? "light"

/**
 * Fills in tone and colors. For each field, in order: colors of the definition, then byTone (map.colors[tone] in app.yaml), then DEFAULT_MAP_COLORS[tone].
 * Pass values whose shape is already validated (the API's resolveTone warns and drops invalid ones before calling this; the web UI calls it only for the setup preview).
 */
export const ResolveBasemapColors = (b: BasemapDefinition, byTone?: (tone: BasemapTone) => BasemapColors): ResolvedBasemap => {
    const tone = BasemapToneOf(b)
    return { ...b, tone, colors: { ...DEFAULT_MAP_COLORS[tone], ...byTone?.(tone), ...b.colors } }
}

/** Glyphs of the built-in fonts (static files of the web UI) */
export const DEFAULT_GLYPHS = "/fonts/{fontstack}/{range}.pbf"

/**
 * Built-in fonts of the core (keep in sync with webui/fonts/build.sh; those of region packs are added by BuiltinFonts in plugin/registry.ts.
 * Japanese Noto Sans CJK JP is in plugins/all_jp/jp). One fontstack is 35 to 40 MB (the kanji ranges), so the set is kept small.
 * - Noto Sans: built by openmaptiles/fonts (also covers Arabic, Thai, Devanagari and so on; kanji use traditional Chinese glyph shapes)
 */
export const BUILTIN_FONTS: FontDefinition[] = [
    {
        id: "noto_sans",
        label: { en_US: "Noto Sans" },
        fonts: ["Noto Sans Regular", "Noto Sans Bold"],
    },
]

/** Whether a basemap is offered for a purpose (a definition without uses is offered for every purpose) */
export const BasemapUsable = (b: Pick<BasemapDefinition, "uses">, purpose: MapPurpose): boolean => !b.uses || b.uses.includes(purpose)

/**
 * Fields that can be written over a built-in basemap (written in map.basemaps like { id, uses }).
 * hidden: true keeps it out of the list (a blank basemap built from a master is appended even if it is not in the list, so write this to hide it).
 */
export const BASEMAP_OVERLAY_KEYS = ["id", "uses", "label", "tone", "colors", "hidden"] as const
type BasemapOverlay = { id: string, hidden?: boolean } & Partial<Pick<BasemapDefinition, "uses" | "label" | "tone" | "colors">>

/** Ids set to hidden: true in map.basemaps */
export const HiddenBasemapIds = (basemaps: readonly unknown[] | undefined): string[] =>
    (basemaps ?? []).flatMap(e => isRecord(e) && typeof e.id === "string" && e.hidden === true ? [e.id] : [])

/**
 * Changes hidden of an id in map.basemaps ("show in the list" for a blank basemap built from a master). To hide, appends { id, hidden: true }
 * (or sets it on an existing override). To show, removes hidden (and the whole entry if it has no other fields; an id not in the list is appended automatically).
 */
export const WithBasemapHidden = (basemaps: readonly (string | BasemapDefinition | BasemapOverlay)[] | undefined, id: string, hidden: boolean): (string | BasemapDefinition | BasemapOverlay)[] => {
    const list = [...basemaps ?? []]
    const i = list.findIndex(e => (typeof e === "string" ? e : e.id) === id)
    if (hidden) {
        if (i < 0) { return [...list, { id, hidden: true }] }
        const e = list[i]
        list[i] = typeof e === "string" ? { id, hidden: true } : { ...e, hidden: true }
        return list
    }
    if (i < 0) { return list }
    const e = list[i]
    if (typeof e === "string" || !("hidden" in e)) { return list }
    const { hidden: _hidden, ...rest } = e as BasemapOverlay
    return Object.keys(rest).length > 1 ? list.with(i, rest) : list.toSpliced(i, 1)
}

/** Maximum length of a basemap id (same as maps.basemap of saved maps) */
export const BASEMAP_ID_MAX = 100

/** Basemap URL: http(s), or a same-origin path (starting with /; // is excluded because it means another host). javascript: and the like are rejected. */
const basemapUrl = z.string().max(2048).regex(/^(?:https?:\/\/[^\s"'<>]+|\/(?!\/)[^\s"'<>]*)$/)
const zoom = z.number().min(0).max(24)
/** Colors are #rrggbb only (rgba, named colors and expressions are rejected) */
const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "must be #rrggbb")

/** Shape of each highlight color field. Fields are validated one by one (GET /system/map drops only the invalid fields and falls through to the next level). */
const BASEMAP_COLOR_FIELDS = {
    active: hexColor,
    palette: z.array(hexColor).min(2).max(10),
    halo: hexColor,
    fill_opacity: z.number().min(0).max(1),
} satisfies Record<keyof BasemapColors, z.ZodType>
/** Shape of colors in a definition (unknown keys are dropped; validation with explanations is SplitBasemapColors) */
export const BasemapColorsSchema = z.object({
    active: BASEMAP_COLOR_FIELDS.active.optional(),
    palette: BASEMAP_COLOR_FIELDS.palette.optional(),
    halo: BASEMAP_COLOR_FIELDS.halo.optional(),
    fill_opacity: BASEMAP_COLOR_FIELDS.fill_opacity.optional(),
})

/**
 * Splits colors by field: the fields that passed, and explanations (in English) for invalid fields and unknown keys. If colors itself is not an object, the whole value is invalid.
 * Shared by MapConfigErrors (saving rejects invalid values) and GET /system/map (warns and falls through to the next level for that field only).
 */
export const SplitBasemapColors = (raw: unknown): { colors: BasemapColors, errors: string[] } => {
    if (!isRecord(raw)) { return { colors: {}, errors: ["must be { active?, palette?, halo?, fill_opacity? }"] } }
    const colors: Record<string, unknown> = {}
    const errors: string[] = []
    Object.entries(raw).forEach(([k, v]) => {
        const field = (BASEMAP_COLOR_FIELDS as Record<string, z.ZodType>)[k]
        if (!field) { errors.push(`unknown key: ${k}`); return }
        if (v === undefined) { return }
        const parsed = field.safeParse(v)
        if (parsed.success) { colors[k] = parsed.data } else { errors.push(`${k}: ${parsed.error.issues.map(i => i.message).join("; ")}`) }
    })
    return { colors: colors as BasemapColors, errors }
}

/**
 * Shape of a basemap definition in app.yaml (and in definitions added from the screen). Unknown keys are dropped (the caller warns).
 * The caller warns about unknown uses values and removes them before passing (so reading an app.yaml from a version with more purposes does not drop the whole definition).
 */
export const BasemapDefinitionSchema = z.object({
    id: z.string().min(1).max(BASEMAP_ID_MAX).regex(/^\S(?:.*\S)?$/),
    label: z.record(z.string(), z.string()).refine(v => Object.keys(v).length > 0, "label is empty"),
    type: z.enum(["raster", "style"]),
    tiles: z.array(basemapUrl).min(1).optional(),
    scheme: z.enum(["xyz", "tms"]).optional(),
    tileSize: z.number().int().positive().optional(),
    minzoom: zoom.optional(),
    maxzoom: zoom.optional(),
    attribution: z.string().max(2000).optional(),
    invert: z.boolean().optional(),
    url: basemapUrl.optional(),
    tone: z.enum(BASEMAP_TONES).optional(),
    colors: BasemapColorsSchema.optional(),
    locales: z.array(z.string()).optional(),
    uses: z.array(z.enum(MAP_PURPOSES)).optional(),
})
    .refine(b => b.type === "raster" ? !!b.tiles : !!b.url, { message: "raster needs tiles, style needs url", path: ["type"] })
    .refine(b => b.minzoom === undefined || b.maxzoom === undefined || b.minzoom <= b.maxzoom, { message: "minzoom > maxzoom", path: ["minzoom"] })

// Checks that the schema and the contract type have the same shape (a mismatch fails type checking)
type BasemapSchemaType = z.infer<typeof BasemapDefinitionSchema>
const basemapSameShape: [BasemapSchemaType] extends [BasemapDefinition] ? ([BasemapDefinition] extends [BasemapSchemaType] ? true : false) : false = true
void basemapSameShape

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

/**
 * Whether an item has the shape of an override of a built-in basemap (only id and the BASEMAP_OVERLAY_KEYS fields). Even with an id that is not built in, such an item is treated like an unknown id
 * (so { id: "gsi_photo", uses: [...] } left in a build without that region pack is not reported as a broken definition).
 */
export const IsBasemapOverlay = (item: unknown): item is BasemapOverlay =>
    isRecord(item) && typeof item.id === "string" && Object.keys(item).every(k => (BASEMAP_OVERLAY_KEYS as readonly string[]).includes(k))

/**
 * Validates map.basemaps and map.purpose_defaults on save (shared by CheckAppConfig in the API and the screen). Returns explanations (in English) of what is wrong; empty means it passes.
 * GET /system/map warns about the same problems and drops them (resolveBasemap in the API), but saving rejects them:
 * definitions with a wrong shape (URLs other than http(s) or a same-origin path, and so on), unknown keys in a definition, unknown purposes, duplicate ids (including built-in ones),
 * fields other than BASEMAP_OVERLAY_KEYS in an override of a built-in basemap, and the shapes of tone and colors (map.colors too). purpose_defaults is checked for shape only
 * (an unknown id, or an id not selectable for that purpose, is warned about by GET /system/map, which moves on to the next candidate).
 * Unknown ids given as strings, and unknown ids in override shape, pass (builds without a region pack).
 */
export const MapConfigErrors = (map: unknown, builtinIds: readonly string[]): string[] => {
    if (map === undefined || map === null) { return [] }
    if (!isRecord(map)) { return ["map must be an object"] }
    const errors: string[] = []
    const shape = BasemapDefinitionSchema.shape
    const { basemaps, purpose_defaults: defaults, colors } = map
    const colorErrors = (at: string, raw: unknown) => SplitBasemapColors(raw).errors.forEach(e => errors.push(`${at}: ${e}`))
    if (basemaps !== undefined && !Array.isArray(basemaps)) { errors.push("map.basemaps must be an array") }
    if (Array.isArray(basemaps)) {
        const ids = basemaps.map((item, i) => {
            const at = `map.basemaps[${i}]`
            if (typeof item === "string") { return item }
            if (!isRecord(item) || typeof item.id !== "string") {
                errors.push(`${at}: must be a basemap id or a definition`)
                return null
            }
            const id = item.id
            if (builtinIds.includes(id) || IsBasemapOverlay(item)) {
                const extra = Object.keys(item).filter(k => !(BASEMAP_OVERLAY_KEYS as readonly string[]).includes(k))
                if (extra.length) { errors.push(`${at} (${id}): a built-in basemap can override only ${BASEMAP_OVERLAY_KEYS.slice(1).join(", ")} (the id is taken): ${extra.join(", ")}`) }
                if (item.uses !== undefined && !shape.uses.safeParse(item.uses).success) { errors.push(`${at} (${id}): invalid uses`) }
                if (item.label !== undefined && !shape.label.safeParse(item.label).success) { errors.push(`${at} (${id}): invalid label`) }
                if (item.tone !== undefined && !shape.tone.safeParse(item.tone).success) { errors.push(`${at} (${id}): tone must be one of ${BASEMAP_TONES.join(", ")}`) }
                if (item.colors !== undefined) { colorErrors(`${at} (${id}) colors`, item.colors) }
                if (item.hidden !== undefined && typeof item.hidden !== "boolean") { errors.push(`${at} (${id}): hidden must be true or false`) }
                return id
            }
            const unknownKeys = Object.keys(item).filter(k => !(k in shape))
            if (unknownKeys.length) { errors.push(`${at} (${id}): unknown key(s): ${unknownKeys.join(", ")}`) }
            // colors gets per-field explanations (SplitBasemapColors), so it is taken out of the definition before checking its shape
            const { colors: definitionColors, ...definition } = item
            const parsed = BasemapDefinitionSchema.safeParse(definition)
            if (!parsed.success) { errors.push(...parsed.error.issues.map(issue => `${at} (${id}) ${issue.path.join(".") || "(root)"}: ${issue.message}`)) }
            if (definitionColors !== undefined) { colorErrors(`${at} (${id}) colors`, definitionColors) }
            return id
        })
        const duplicates = [...new Set(ids.filter((id, i) => id !== null && ids.indexOf(id) !== i))]
        if (duplicates.length) { errors.push(`duplicate basemap id(s) in map.basemaps: ${duplicates.join(", ")}`) }
    }
    if (defaults !== undefined && !isRecord(defaults)) { errors.push("map.purpose_defaults must be an object") }
    if (isRecord(defaults)) {
        Object.entries(defaults).forEach(([purpose, value]) => {
            const at = `map.purpose_defaults.${purpose}`
            if (!(MAP_PURPOSES as readonly string[]).includes(purpose)) { errors.push(`${at}: unknown purpose`); return }
            if (!isRecord(value) || Object.entries(value).some(([k, v]) => !["light", "dark"].includes(k) || typeof v !== "string")) {
                errors.push(`${at}: must be { light?: id, dark?: id }`)
            }
        })
    }
    if (colors !== undefined && !isRecord(colors)) { errors.push("map.colors must be an object") }
    if (isRecord(colors)) {
        Object.entries(colors).forEach(([tone, value]) => {
            if (!(BASEMAP_TONES as readonly string[]).includes(tone)) { errors.push(`map.colors.${tone}: unknown tone (${BASEMAP_TONES.join(", ")})`); return }
            if (value !== undefined) { colorErrors(`map.colors.${tone}`, value) }
        })
    }
    return errors
}

/** map in app.yaml */
export interface MapConfig {
    /**
     * Basemaps to use: built-in ids or definitions. All built-in ones (of the enabled regions) when omitted.
     * An object with a built-in id is an override of that basemap (BASEMAP_OVERLAY_KEYS only; other fields are warned about and ignored).
     */
    basemaps?: (string | BasemapDefinition | BasemapOverlay)[]
    /**
     * Highlight colors per tone. They apply to fields not given in a basemap's colors (override or definition); fields missing here use the core default (DEFAULT_MAP_COLORS).
     * Written in YAML only (not shown on the setup screen).
     */
    colors?: Partial<Record<BasemapTone, BasemapColors>>
    /** Default for the light theme (when there is no per-purpose setting). The same as the dark default when omitted (the basemap is not switched by theme, so shapes stay easy to see). */
    default_basemap?: string
    /** Default for the dark theme (when there is no per-purpose setting). The first with tone dark when omitted (the first one if none). */
    default_dark_basemap?: string
    /**
     * Defaults per purpose. For an omitted purpose or theme: default_basemap / default_dark_basemap, then the first one selectable for that purpose
     * (for dark, the first with tone dark, or the first one; for light, the same as the dark default).
     */
    purpose_defaults?: Partial<Record<MapPurpose, { light?: string, dark?: string }>>
    /** Label fonts: built-in ids or definitions. All built-in ones when omitted. */
    fonts?: (string | FontDefinition)[]
    /** Default font (id). If it cannot be chosen for the locale, the first selectable one. */
    default_font?: string
    /** URL of glyphs (font pbf files) with {fontstack} and {range}. DEFAULT_GLYPHS when omitted. */
    glyphs?: string
    /**
     * Initial map view (center and zoom, or an extent). When omitted: the extent of the pack if exactly one region is enabled (recommended.view or bbox in kazamap-plugin.json),
     * or the whole world if several are (users can choose a main region in My account). Written in YAML only (not shown on the setup screen).
     */
    default_view?: MapView
    /**
     * Whether the style of blank basemaps built from masters (GET /system/basemaps/:id/style.json) is also served to people who are not signed in.
     * true when omitted (the content is public information only, and PMTiles need no authentication either). false takes effect only in strict mode (simple mode ignores it). Written in YAML only.
     */
    basemap_style_guest?: boolean
}

/** Map view: a center ([lon, lat]) and zoom, or an extent ([west, south, east, north] in lon/lat) */
export type MapView = { center: [number, number], zoom: number } | { bbox: [number, number, number, number] }

const inRange = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max

/**
 * Turns an extent (bbox or recommended.view of the manifest; one box or an array of boxes) into a map view. If it crosses the antimeridian, east gets +360 (MapLibre's way of writing extents; FitBoundsOf).
 * An invalid shape gives the whole world (manifests are validated at startup).
 */
export const BBoxView = (bbox: readonly number[] | readonly (readonly number[])[]): { bbox: [number, number, number, number] } =>
    ({ bbox: FitBoundsOf(ParseLonLatBoxes(bbox)) ?? [-180, -90, 180, 90] })

/** Checks the shape of a map view (unknown keys are dropped). Returns null if invalid. */
export const ParseMapView = (v: unknown): MapView | null => {
    if (typeof v !== "object" || v === null) { return null }
    const { center, zoom, bbox } = v as { center?: unknown, zoom?: unknown, bbox?: unknown }
    if (Array.isArray(bbox)) {
        // One box. An extent crossing the antimeridian may have west > east or east +360 (east of 180 to 540); both are normalized to the FitBoundsOf form (east +360).
        const [w, s, e, n] = bbox
        const f = bbox.length === 4 && inRange(s, -90, 90) && inRange(n, -90, 90) && s < n && w !== e ? FitBoundsOf(SplitBBox(bbox)) : null
        return f ? { bbox: f } : null
    }
    if (Array.isArray(center)) {
        const [lon, lat] = center
        return center.length === 2 && inRange(lon, -180, 180) && inRange(lat, -90, 90) && inRange(zoom, 0, 24) ? { center: [lon, lat], zoom } : null
    }
    return null
}

/**
 * A basemap in GET /system/map with tone and colors resolved. Four-level priority: override in app.yaml, colors of the definition,
 * map.colors[tone] in app.yaml, DEFAULT_MAP_COLORS[tone] (filled per field). The web UI uses it without knowing how the levels are combined.
 */
export type ResolvedBasemap = BasemapDefinition & { tone: BasemapTone, colors: MapColors, generated?: GeneratedBasemapMark }

/**
 * Marker on a blank basemap built from a master. stale: the master, the source boundaries, or the rows selected by date differ from now (the old one keeps being served until rebuilt).
 * as_of is the as-of date of the master when it was built (asOf of the attribution, YYYY-MM-DD; shown as "basemap built from the master of that year").
 */
export interface GeneratedBasemapMark {
    stale: boolean
    as_of: string | null
}

/** Response of GET /system/map (the settings the web UI uses to build a map) */
export interface MapSettings {
    /** Where tiles are fetched from (tile_server_endpoint in app.yaml) */
    tile_server_endpoint: string
    basemaps: ResolvedBasemap[]
    default_basemap: string | null
    default_dark_basemap: string | null
    /** Defaults resolved per purpose (every purpose is present; null if nothing is selectable for it) */
    purpose_defaults: Record<MapPurpose, { light: string | null, dark: string | null }>
    /** Glyphs URL (glyphs of the style) */
    glyphs: string
    fonts: FontDefinition[]
    default_font: string | null
    /** Initial map view (map.default_view in app.yaml, else the pack's extent if exactly one region is enabled). null is the whole world. The user's main region (localStorage of the web UI) wins. */
    default_view: MapView | null
}

/** Names of the fontstacks being served (for checking text-font of styles; all in the settings, regardless of locale) */
export const ServedFonts = (settings: Pick<MapSettings, "fonts"> | null | undefined): string[] =>
    [...new Set((settings?.fonts ?? []).flatMap(f => f.fonts))]

/**
 * Default fontstack. Order of choice: default_font in app.yaml (if it is limited to certain locales, only for those locales),
 * then a font whose locales include this locale (recommended by a region pack), then the first font without locales, then the first in the settings.
 * locales is used only for choosing the default (the choices themselves are decided by region).
 */
export const DefaultFontFor = (settings: Pick<MapSettings, "fonts" | "default_font"> | null | undefined, locale: string): string | null => {
    const fonts = settings?.fonts ?? []
    const font = fonts.find(f => f.id === settings?.default_font && (!f.locales || f.locales.includes(locale)))
        ?? fonts.find(f => f.locales?.includes(locale))
        ?? fonts.find(f => !f.locales)
        ?? fonts[0]
    return font?.fonts[0] ?? null
}
