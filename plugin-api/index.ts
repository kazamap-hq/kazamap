// kazamap-plugin-api: the contract for packs (plugins/<id>/: region, language, CRS, import and bundle packs).
//
// A pack may import only this contract, never the internals of api, webui or shared (plugin-api/check.ts enforces this).
// Packs read only types from here: `import type { RegionPack } from "kazamap-plugin-api"` (resolved by tsconfig paths, erased at runtime).
// The contract has no dependencies (not even zod). The zod schema of the manifest lives on the validating side (shared/plugin/types.ts in
// the core), and the core's type check confirms that it has the same shape as the types here.
// Pack authors can run the same validation with the checker (check.ts) and the contract tests (harness/).
//
// IDs are namespaced (pack id + ".", e.g. jp.date_ja). IDs a pack used before it was namespaced (e.g. date_ja) are mapped
// through the definition's aliases; saved Plans and imports.summary are never rewritten.
// SECURITY (SQL): SQL received from a pack (DuckDB macros for normalizers and grids, PG expressions for code keys) must be expressions and macros only.
// Macro names must start with kz_<pack id>_ so they cannot collide with the core's kz_ names.

/** Version of the pack contract (apiVersion in kazamap-plugin.json). Bumped by any change that breaks compatibility. */
export const PLUGIN_API_VERSION = 1

/** Shape of a pack id (also the directory name and the ID namespace). */
export const PLUGIN_ID_RE = /^[a-z][a-z0-9_]{0,31}$/

/** Locale (e.g. ja_JP) -> text. A locale that is missing falls back to the pack's default (the first entry). */
export type LocalizedText = Record<string, string>

/**
 * Kinds of pack.
 * - region: a region (basemaps, fonts, open data, reference data, grids, geocoders). Only this kind is chosen with regions in app.yaml.
 * - language: a language (character encoding candidates, word dictionaries, value parsing such as the Japanese calendar).
 * - crs: coordinate reference systems (SRID table and candidates, datums). bbox is the extent of the SRID table (world-wide when omitted).
 * - import: an import-only pack (declarations only, no region).
 *   The three kinds other than region are enabled only while a region pack of the same bundle is enabled (always, if the bundle has
 *   no region pack). Outside a bundle they are enabled whenever they are in the build.
 * - bundle: a bundle pack. It only lists the packs inside it with packs; plugin-api/gen.mjs expands it into those packs and it is not read at runtime.
 */
export const PLUGIN_KINDS = ["region", "language", "crs", "import", "bundle"] as const
export type PluginKind = (typeof PLUGIN_KINDS)[number]

/** kazamap-plugin.json. Validated with zod at startup; only a pack that fails is disabled. */
export interface PluginManifest {
    /** In the PLUGIN_ID_RE shape. Same as the directory name. */
    id: string
    apiVersion: typeof PLUGIN_API_VERSION
    version: string
    /** Kind of pack (region when omitted, for packs that predate this field). */
    kind?: PluginKind
    /**
     * Whether this is an extension pack. Only while an extension pack is enabled does the import screen show guidance and scenarios for
     * fine-grained reference data such as ABR (the ScenarioGroupDef groups with extension set). The standard geocoding reaches
     * municipalities only (representative points of the master), and does not show these.
     */
    extension?: boolean
    /**
     * Sort rank (smaller comes first; 0 when omitted). When several packs have a candidate with the same id (SRID number, datum,
     * character encoding, basemap, font), the pack that comes first wins.
     * Packs with the same rank follow the generation order (directory name order under plugins/; inside a bundle, the order of its packs).
     */
    rank?: number
    /** The packs inside a bundle pack (kind: bundle). path is relative to this manifest's directory; rank overrides that pack's rank. */
    packs?: { path: string, rank?: number }[]
    /** Display name. Locale (e.g. ja_JP) -> name. */
    name: LocalizedText
    /**
     * Extent of the region (EPSG:4326, PackBBox). Used as "the region's extent" when scoring SRIDs and guessing longitude/latitude columns.
     * A region that crosses the antimeridian uses an array of two boxes
     * (for the US, from Guam at 144 to the Virgin Islands at -64: [[144, -15, 180, 72], [-180, -15, -64, 72]]).
     */
    bbox?: PackBBox
    license: string
    /** Maintainers (required for official packs; a pack without maintainers is dropped from the official set). */
    maintainers?: { name: string, github?: string, url?: string }[]
    /** Recommended settings when this region is chosen (the "country or region" step of the setup). */
    recommended?: {
        locale?: string
        basemap?: string
        font?: string
        /**
         * Initial map view as a single [west, south, east, north] box (used when app.yaml has no map.default_view). Defaults to bbox.
         * Use it to focus on the mainland when bbox is too wide because it crosses the antimeridian or includes islands.
         * A box that crosses the antimeridian is written with west > east, or with east + 360 (east greater than 180).
         */
        view?: [number, number, number, number]
    }
}

/**
 * Extent (EPSG:4326): one [west, south, east, north] box, or an array of one or two boxes.
 * - One box: normally west <= east. west > east means it crosses the antimeridian (the RFC 7946 section 5.2 notation).
 * - Array: every box has west <= east and longitudes within +/-180. With two boxes, the east of one is 180, the west of the other is -180,
 *   and their south and north are the same (a range that crosses the antimeridian, split at the antimeridian).
 */
export type PackBBox = [number, number, number, number] | [number, number, number, number][]

/** The boxes of an extent (a single box becomes a list of one). */
const bboxesOf = (bbox: Readonly<PackBBox>): readonly (readonly [number, number, number, number])[] =>
    (typeof bbox[0] === "number" ? [bbox] : bbox) as readonly (readonly [number, number, number, number])[]

/** Whether the longitude is within the west-east range of the extent (west > east crosses the antimeridian). */
export const LonInBBox = (lon: number, bbox: Readonly<PackBBox>): boolean =>
    bboxesOf(bbox).some(([w, , e]) => w <= e ? lon >= w && lon <= e : lon >= w || lon <= e)

/** Whether the point is inside the extent (west > east crosses the antimeridian). */
export const PointInBBox = (lon: number, lat: number, bbox: Readonly<PackBBox>): boolean =>
    bboxesOf(bbox).some(b => LonInBBox(lon, b) && lat >= b[1] && lat <= b[3])

// ------------------------------------------------------------------ Column types, basemaps, fonts (same definitions as the core)

/**
 * Column types after import. They are used as-is in CREATE TABLE, so only the types listed here are allowed.
 * null (omitted) leaves the type to inference (DuckDB type inference on the server, InferImportType in shared/ingest/duckdb_types.ts;
 * the web UI preview follows the same rules).
 */
export const IMPORT_COLUMN_TYPES = [
    "text", "integer", "bigint", "double precision", "numeric", "boolean",
    "date", "timestamp", "timestamptz", "time", "jsonb", "bytea",
] as const
export type ImportColumnType = (typeof IMPORT_COLUMN_TYPES)[number]

/** The core's value normalizers (full-width to half-width, hyphen variants, number notation). Pack normalizers are NormalizerDef (usable in a scenario column's normalize). */
export const CORE_COLUMN_NORMALIZERS = ["half_width", "hyphen", "number"] as const

/**
 * Screens that use a basemap. view: table maps and saved maps. import: the map in vector and raster import. edit: geometry editing.
 * Used only for the default choice and for narrowing the choices (the basemap switcher on the map can always change it).
 * More may be added later, so check membership with includes.
 */
export const MAP_PURPOSES = ["view", "import", "edit"] as const
export type MapPurpose = (typeof MAP_PURPOSES)[number]

/** Brightness class of a basemap: dark, light (pale) or imagery (photos). More may be added later, so check membership with includes. */
export const BASEMAP_TONES = ["dark", "light", "imagery"] as const
export type BasemapTone = (typeof BASEMAP_TONES)[number]

/**
 * Colors for what kazamap draws on top of a basemap (colors are #rrggbb only).
 * Outline width and drawing style are the same for all basemaps and are decided by the drawing code.
 */
export interface BasemapColors {
    /** What the pointer is over (hover). */
    active?: string
    /** Colors assigned in turn to selected items and items added to the map (2 to 10 colors, shared by both). */
    palette?: string[]
    /** Outline (halo) color. */
    halo?: string
    /** Fill opacity of polygons (0 to 1). */
    fill_opacity?: number
}

/**
 * Definition of a basemap. raster is a tile URL; style is the URL of a MapLibre style JSON (vector).
 * Choices are narrowed by region (only enabled region packs appear) and by purpose (uses). locales is used only for the default choice in that locale.
 */
export interface BasemapDefinition {
    id: string
    /** Display name. Locale key (e.g. ja_JP) -> name. A missing locale falls back to the first value. */
    label: Record<string, string>
    type: "raster" | "style"
    /** raster: tile URLs ({z}/{x}/{y}). */
    tiles?: string[]
    /** raster: xyz (default) or tms (y counts from the south). */
    scheme?: "xyz" | "tms"
    /** raster: tile size (default 256). */
    tileSize?: number
    minzoom?: number
    maxzoom?: number
    /** raster: attribution (HTML). */
    attribution?: string
    /** raster: invert brightness and reduce saturation to get a dark version (provides dark without another tile source). */
    invert?: boolean
    /** style: URL of the style JSON. */
    url?: string
    /** Brightness of the map (BASEMAP_TONES; light when omitted). Used for the default dark choice and as the default of colors per tone. */
    tone?: BasemapTone
    /** Highlight colors. Omitted fields are filled from map.colors[tone] in app.yaml, then the core default (DEFAULT_MAP_COLORS). */
    colors?: BasemapColors
    /** Locales (e.g. ja_JP) for which this is the default choice. Does not affect whether it is offered as a choice. */
    locales?: string[]
    /** Purposes it is offered for (MAP_PURPOSES). All purposes when omitted; [] means no purpose offers it. */
    uses?: MapPurpose[]
}

/**
 * Font for labels (symbol layers). fonts are fontstack names (the names written in text-font, and {fontstack} in glyphs), listing weights (the first is the default).
 * The pbf files are static files of the web UI (/fonts/<fontstack>/<range>.pbf). The core's are built by webui/fonts/build.sh;
 * a pack's are built at build time by webui/fonts/build_all.sh from the declaration in data/fonts.json (FontSourcesFile).
 * Fontstacks are not combined: they are served statically, so listing two or more in text-font would look for a pbf named "A,B" that does not exist.
 * When adding a definition, put its pbf files under the web UI's /fonts (nginx mounts html/fonts), or point map.glyphs at another glyph server.
 */
export interface FontDefinition {
    id: string
    /** Display name. Locale key (e.g. ja_JP) -> name. A missing locale falls back to the first value. */
    label: Record<string, string>
    /** Fontstack names (weights; the first is the default). */
    fonts: string[]
    /** Locales (e.g. ja_JP) for which this is the default choice. Does not affect whether it is offered as a choice. */
    locales?: string[]
}

/**
 * The source of a pack's fonts (data/fonts.json). A pack has no shell: fetching and generating pbf files is done by the core's
 * webui/fonts/build_all.sh as declared (one source = one fontstack). OTF and TTF become pbf with build_pbf_glyphs; for a zip of
 * prebuilt pbf files, only the <range>.pbf files inside dir are extracted (webui/fonts/unzip_pbf.sh).
 * The full license text goes in each fontstack's LICENSE.txt.
 * The shape is checked in two places, CheckFontSources and the jq in build_all.sh (the build also runs packs that skipped the checker, so both carry the same rules).
 */
export interface FontSourcesFile {
    sources: {
        /** Name of the fontstack to build (the name written in FontDefinition.fonts; it becomes the output directory name). */
        fontstack: string
        /** Source file (https, version-pinned URL ending in .otf, .ttf or .zip of prebuilt pbf files). */
        url: string
        sha256: string
        /** Required for a zip only: the directory inside the zip that holds the pbf files (up to 4 levels separated by /). */
        dir?: string
    }[]
    license: {
        /** SPDX identifier (one of FONT_LICENSES). */
        id: (typeof FONT_LICENSES)[number]
        /** Full license text (https, version-pinned URL). */
        url: string
        sha256: string
    }
}

/** Licenses allowed for fonts (redistributable, with the full text bundled). */
export const FONT_LICENSES = ["OFL-1.1", "Apache-2.0", "UFL-1.0", "MIT"] as const
/**
 * A fontstack name (letters, digits, space, - and _; . and / are not allowed, so it cannot escape the output directory).
 * A trailing space is not allowed: "Noto Sans" and "Noto Sans " would be indistinguishable, and Windows file systems drop trailing spaces.
 */
export const FONTSTACK_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 _-]{0,62}[A-Za-z0-9_-])?$/
/**
 * URL of a source or license file: https, and the host and path contain no quotes, spaces, ? or #. The host must look like
 * "label. ... .TLD of 2+ letters" (no IP literals, localhost or single-label hosts), which reduces GETs to addresses inside the build
 * environment such as 169.254.169.254. Internal DNS names such as .internal and redirect targets are not covered.
 */
export const FONT_URL_RE = /^https:\/\/(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?::[0-9]+)?\/[A-Za-z0-9._~%+\/-]+$/
/** Maximum number of sources in one pack. */
export const FONT_SOURCES_MAX = 16
/** Directory inside a zip (same characters as a fontstack, up to 4 levels separated by /; cannot become .. or an absolute path, and has no unzip wildcard characters). */
export const FONT_ZIP_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9 _-]{0,63}){0,3}$/
export const SHA256_RE = /^[0-9a-f]{64}$/

/** Validates data/fonts.json (the result of JSON.parse). Returns the first reason when invalid, otherwise null. */
export const CheckFontSources = (raw: unknown): string | null => {
    const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
    const unknownKey = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).find(k => !keys.includes(k))
    if (!isObj(raw)) { return "not an object" }
    const top = unknownKey(raw, ["sources", "license"])
    if (top !== undefined) { return `unknown key "${top}"` }
    if (!Array.isArray(raw.sources) || !raw.sources.length) { return "sources must be a non-empty array" }
    if (raw.sources.length > FONT_SOURCES_MAX) { return `sources must have at most ${FONT_SOURCES_MAX} entries` }
    const seen = new Set<string>()
    for (const [i, s] of raw.sources.entries()) {
        const at = `sources.${i}`
        if (!isObj(s)) { return `${at}: not an object` }
        const k = unknownKey(s, ["fontstack", "url", "sha256", "dir"])
        if (k !== undefined) { return `${at}: unknown key "${k}"` }
        if (typeof s.fontstack !== "string" || !FONTSTACK_RE.test(s.fontstack)) { return `${at}: invalid fontstack` }
        if (seen.has(s.fontstack)) { return `${at}: duplicate fontstack "${s.fontstack}"` }
        seen.add(s.fontstack)
        if (typeof s.url !== "string" || !FONT_URL_RE.test(s.url) || !/\.(otf|ttf|zip)$/.test(s.url)) { return `${at}: url must be https and end with .otf, .ttf or .zip` }
        if (s.url.endsWith(".zip") ? typeof s.dir !== "string" || !FONT_ZIP_DIR_RE.test(s.dir) : "dir" in s) { return `${at}: dir is required for a zip (and only for a zip)` }
        if (typeof s.sha256 !== "string" || !SHA256_RE.test(s.sha256)) { return `${at}: invalid sha256` }
    }
    const l = raw.license
    if (!isObj(l)) { return "license must be an object" }
    const lk = unknownKey(l, ["id", "url", "sha256"])
    if (lk !== undefined) { return `license: unknown key "${lk}"` }
    if (typeof l.id !== "string" || !(FONT_LICENSES as readonly string[]).includes(l.id)) { return `license: id must be one of ${FONT_LICENSES.join(", ")}` }
    if (typeof l.url !== "string" || !FONT_URL_RE.test(l.url)) { return "license: url must be https" }
    if (typeof l.sha256 !== "string" || !SHA256_RE.test(l.sha256)) { return "license: invalid sha256" }
    return null
}

// ------------------------------------------------------------------ Basemap styles

/**
 * A pack's basemap styles (MapLibre style JSON files in data/styles/, and the GeoJSON they read). At web UI build time
 * (plugin-api/gen.mjs --styles-out) only the files that passed validation are copied to the static path /basemaps/<pack id>/<name>.
 * A definition uses type: "style" and url: "/basemaps/<pack id>/<name>.json" (a same-origin path).
 * SECURITY (basemap styles): the files are served from the same origin, so name, kind and size are restricted, and everything a style fetches
 * (source, glyphs, sprite, and every string that looks like a URL, including inside expressions) must be https (also inside pmtiles://)
 * or a file in the same pack's data/styles. Host names are not restricted here (check.ts puts them in front of a human reviewer,
 * and in diff mode a new host is level L2; see snapshot.ts).
 * The same function does the validation in check.ts and gen.mjs (the build also runs packs that skipped the checker, so a file that fails is not copied).
 */
export const BASEMAP_STYLES_PATH = "/basemaps/"
/** File names in data/styles (lowercase letters, digits, _ and -; . and / are not allowed, so it cannot escape the target directory). The kind is .json (style) or .geojson. */
export const STYLE_FILE_RE = /^[a-z0-9][a-z0-9_-]{0,63}\.(?:json|geojson)$/
/** Maximum file size in bytes. A style is mostly expressions (hundreds of KB); GeoJSON is things like low-zoom landmasses. */
export const STYLE_FILE_MAX_BYTES = { json: 4 * 1024 * 1024, geojson: 16 * 1024 * 1024 } as const
/** Top-level style keys (the style-spec root keys that a basemap needs). */
const STYLE_TOP_KEYS = ["version", "name", "metadata", "center", "zoom", "bearing", "pitch", "sources", "layers", "glyphs", "sprite", "transition", "light", "sky", "projection"]
/** Allowed source types (image and video are not allowed because they load external images and videos). */
const STYLE_SOURCE_TYPES = ["vector", "raster", "raster-dem", "geojson"]
/**
 * A URL fetched from outside: https, with a host name (up to an alphabetic TLD; no IP addresses or localhost, so it cannot point inside the user's machine).
 * The path may contain tile and font templates ({...}) and a query (no quotes, spaces, < or >).
 */
const STYLE_HTTPS_RE = /^https:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}(?::[0-9]{1,5})?\/[A-Za-z0-9._~%+\/{}?=&,-]*$/
const GEOJSON_TYPES = ["FeatureCollection", "Feature", "GeometryCollection", "Point", "MultiPoint", "LineString", "MultiLineString", "Polygon", "MultiPolygon"]

/**
 * Validates one file in data/styles (raw is the JSON.parse result, bytes the file size, files the names in the same pack's data/styles).
 * error is the first reason when invalid; urls are the https URLs it fetches (for pmtiles://, the inner https URL; used for human review and host diffs).
 * SECURITY (basemap styles): when changing, keep the rule that nothing reaches outside https or the pack's own files; see BASEMAP_STYLES_PATH.
 */
export const CheckBasemapStyleFile = (packId: string, name: string, bytes: number, raw: unknown, files: readonly string[]): { error: string | null, urls: string[] } => {
    const urls: string[] = []
    const fail = (error: string) => ({ error, urls })
    const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
    if (!STYLE_FILE_RE.test(name)) { return fail("invalid file name (a-z, 0-9, _ and -, ending with .json or .geojson)") }
    const kind = name.endsWith(".geojson") ? "geojson" : "json"
    if (bytes > STYLE_FILE_MAX_BYTES[kind]) { return fail(`too large (${bytes} bytes; at most ${STYLE_FILE_MAX_BYTES[kind]})`) }
    if (kind === "geojson") {
        return isObj(raw) && typeof raw.type === "string" && GEOJSON_TYPES.includes(raw.type) ? { error: null, urls } : fail("not a GeoJSON object")
    }
    if (!isObj(raw)) { return fail("not an object") }
    const top = Object.keys(raw).find(k => !STYLE_TOP_KEYS.includes(k))
    if (top !== undefined) { return fail(`unknown key "${top}"`) }
    if (raw.version !== 8) { return fail("version must be 8") }
    if (!isObj(raw.sources)) { return fail("sources must be an object") }
    if (!Array.isArray(raw.layers)) { return fail("layers must be an array") }

    /** One URL to fetch: https, pmtiles://https, or a file of the same pack's data/styles (a same-origin path). Returns the reason when invalid. */
    const own = `${BASEMAP_STYLES_PATH}${packId}/`
    const checkUrl = (at: string, v: unknown): string | null => {
        if (typeof v !== "string") { return `${at}: must be a string` }
        const inner = v.startsWith("pmtiles://") ? v.slice("pmtiles://".length) : v
        if (STYLE_HTTPS_RE.test(inner)) { urls.push(inner); return null }
        // Only names that are themselves validated may be referenced (files such as x.html are not copied, so they cannot be referenced either).
        const ref = v.slice(own.length)
        if (inner === v && v.startsWith(own) && STYLE_FILE_RE.test(ref) && files.includes(ref)) { return null }
        return `${at}: must be https://<host>/… (or pmtiles://https://…) or ${own}<a file in data/styles>: ${v.slice(0, 120)}`
    }
    for (const [id, s] of Object.entries(raw.sources)) {
        const at = `sources.${id}`
        if (!isObj(s)) { return fail(`${at}: not an object`) }
        if (typeof s.type !== "string" || !STYLE_SOURCE_TYPES.includes(s.type)) { return fail(`${at}: type must be one of ${STYLE_SOURCE_TYPES.join(", ")}`) }
        if ("url" in s) { const e = checkUrl(`${at}.url`, s.url); if (e) { return fail(e) } }
        if ("tiles" in s) {
            if (!Array.isArray(s.tiles)) { return fail(`${at}.tiles: must be an array`) }
            for (const [i, t] of s.tiles.entries()) { const e = checkUrl(`${at}.tiles.${i}`, t); if (e) { return fail(e) } }
        }
        // The data of a geojson source is a URL or inline GeoJSON (an object).
        if (s.type === "geojson" && typeof s.data === "string") { const e = checkUrl(`${at}.data`, s.data); if (e) { return fail(e) } }
    }
    if ("glyphs" in raw) {
        const e = checkUrl("glyphs", raw.glyphs)
        if (e) { return fail(e) }
        if (!String(raw.glyphs).includes("{fontstack}") || !String(raw.glyphs).includes("{range}")) { return fail("glyphs: must contain {fontstack} and {range}") }
    }
    if ("sprite" in raw) {
        const sprites = Array.isArray(raw.sprite) ? raw.sprite : [{ url: raw.sprite }]
        for (const [i, s] of sprites.entries()) { const e = checkUrl(`sprite.${i}`, isObj(s) ? s.url : s); if (e) { return fail(e) } }
    }
    // Besides the fields checked above, strings that look like a URL are not allowed anywhere else either (inside expressions, metadata and so on),
    // so a newer MapLibre that reads more fields still cannot fetch from outside. URLs checked above are matched again here (they pass under the same rule).
    const URL_LIKE_RE = /:\/\/|^\/\/|^\s*(?:data|blob|javascript|vbscript|file):/i
    const stack: [string, unknown][] = [["", raw]]
    while (stack.length) {
        const [at, v] = stack.pop()!
        if (typeof v === "string") {
            if (URL_LIKE_RE.test(v)) { const e = checkUrl(at || "(root)", v); if (e) { return fail(e) } }
        } else if (Array.isArray(v)) {
            v.forEach((x, i) => stack.push([`${at}.${i}`, x]))
        } else if (isObj(v)) {
            for (const [k, x] of Object.entries(v)) {
                if (URL_LIKE_RE.test(k)) { return fail(`${at}: a key looks like a URL: ${k.slice(0, 120)}`) }
                stack.push([at ? `${at}.${k}` : k, x])
            }
        }
    }
    return { error: null, urls: [...new Set(urls)] }
}

// ------------------------------------------------------------------ SRID

export type SridKind = "geographic" | "webmercator" | "plane" | "utm"

/** One SRID that can be explained (a choice in the SRID field, its display name, and the kind of candidate). */
export interface SridEntry {
    srid: number
    kind: SridKind
    /** Datum (an id of SridProvider.datums; WGS84 is the core's "wgs84"). */
    datum: string
    /** Zone of the plane rectangular coordinate system, or the UTM zone. */
    zone: number | null
    /** Display name (e.g. "JGD2011 / Japan Plane Rectangular CS IX"). */
    label: LocalizedText
    /**
     * Area of use (PackBBox; the EPSG area of use). When present, whether a point read with this SRID is inside the region is judged against
     * this extent instead of the pack's bbox (zones of US state plane systems: a point read with a neighboring state's zone is rejected).
     */
    bbox?: PackBBox
}

export interface SridDatumDef {
    id: string
    /** Display name (e.g. "JGD2011"). */
    label: LocalizedText
    /** Score factor for candidates at the same position (when there is no hint, slightly favors the newer datum). */
    factor: number
    /** For longitude/latitude candidates, also treat WGS84 hints as matching (no practical difference; JGD2011). */
    wgs84Equivalent?: boolean
    /** Short name used when switching inside a group (datumGroups), e.g. "2011". */
    shortLabel?: LocalizedText
    /** One-line hint for people who are unsure which datum their data uses (shown above the candidates). */
    hint?: LocalizedText
}

/**
 * A group of datums (one dropdown above the SRID candidates). Datums whose conversion results are almost the same, and whose difference
 * is hard for users to see, are merged into one, and the choice inside the group uses short names
 * (JGD2011 and JGD2000 become one JGD entry with 2011 / 2000).
 */
export interface SridDatumGroup {
    id: string
    label: LocalizedText
    /** Ids of datums (listed in default order; the first is the default). */
    datums: string[]
    /** One-line hint about the difference inside the group and how to choose when unsure. */
    hint?: LocalizedText
}

/**
 * The SRID table and the clues for scoring. The tables (srids, candidates, datumVariants, datums, datumGroups, hints, ai) belong to a CRS
 * pack (kind: crs); subdivisions and locateReference belong to a region pack (subdivisions and reference data are the region's).
 * All fields are optional (the core treats a missing field as empty).
 */
export interface SridProvider {
    /** SRIDs that can be explained (the SRID field's choices follow this order). */
    srids?: SridEntry[]
    /**
     * Candidates that are converted and scored (taken from srids). For longitude/latitude, swap covers swapped columns;
     * for plane rectangular coordinates, swap covers the surveying convention (X = north).
     */
    candidates?: { srid: number, swap: boolean }[]
    /** Other datums that land at the same position (representative SRID -> SRIDs of other datums). Can also be added to the core's 4326. */
    datumVariants?: Record<number, number[]>
    /** Datums (newest first; used to order ties). */
    datums?: SridDatumDef[]
    /** Groups of datums (a datum that is in no group stands alone). */
    datumGroups?: SridDatumGroup[]
    /**
     * Subdivisions of the region (prefectures, states). Counted from the start of an address or from the file name, and used to score the zone
     * of a plane rectangular coordinate system. zones maps a zone to the subdivisions that use it. of maps an address value to a subdivision name
     * (one of names; null when unreadable) and reads addresses where the subdivision is not first (US "..., Springfield, IL 62701").
     * Without it, a match of names at the start of the address is used.
     */
    subdivisions?: { label: LocalizedText, names: string[], zones: Record<number, string[]>, of?: (address: string) => string | null }
    /**
     * Zones and datums read from text (file name, .prj, metadata); EPSG numbers and WGS84 are read by the core.
     * srids are SRIDs that a name decides uniquely (names in ESRI .prj files, which carry no EPSG number:
     * NAD_1983_StatePlane_..._FIPS_0403_Feet -> 2227). They are scored with the same weight as an EPSG number.
     */
    hints?: (text: string) => { srids?: number[], zones: number[], datum: string | null }
    /**
     * Reference data used when scoring SRIDs to look up whether a converted point falls in the address's subdivision (the id of a
     * ReferenceKindDef with use: "boundary"). Returns names too when the columns have the roles prefecture_name, municipality_name and ward_name.
     * Used by POST /imports/locate.
     */
    locateReference?: string
    /** Text given to the AI (English; commonly used EPSG numbers and cautions). */
    ai?: string
}

// ------------------------------------------------------------------ SQL templates

/**
 * The place in a SQL expression template where the value expression goes. It must appear exactly once in the template (not inside a string literal; this is
 * checked on the syntax tree). Templates are not functions ((expr) => string) so that the template that is checked is the same one that runs
 * (a function could tell the checker's value from a real one).
 */
export const SQL_VALUE = "{value}"

/*
 * Normalizers, code keys and grids are written as plain object literals. The core reads its fields once at load time, copies them and freezes the copy
 * (so getters or a later rewrite of macros cannot make it run SQL different from what was checked).
 * If written as a class instance, prototype methods are not copied.
 */

/**
 * Replaces SQL_VALUE in the template with the expression (the expression is wrapped in parentheses). Throws unless SQL_VALUE appears exactly once
 * (registration already rejects such templates).
 * The whole result is also wrapped in ( and a newline + ): even if a template ends in a line comment (--), it cannot swallow the rest of the core's SQL on the same line.
 * The allow-list check (sql_allow.ts) builds its SQL with this same function, so the checked form and the running form are the same.
 * SECURITY (SQL): do not change the wrapping or the exactly-once rule; the allow-list check relies on them.
 */
export const ApplySqlTemplate = (template: string, expr: string): string => {
    const parts = template.split(SQL_VALUE)
    if (parts.length !== 2) { throw new Error(`SQL template must contain ${SQL_VALUE} exactly once`) }
    return `(${parts[0]}(${expr})${parts[1]}\n)`
}

// ------------------------------------------------------------------ Value normalization

/**
 * Normalization for how values are read (such as the Japanese calendar). Applied after the core's half_width and hyphen. Mutually exclusive with the
 * core's number: when number is present it is not applied.
 * The JS version (apply) and the DuckDB macros (macros, sql) must give the same result (confirmed by the contract tests).
 */
export interface NormalizerDef {
    id: string
    /** IDs the pack used before (to map saved Plans). */
    aliases?: string[]
    label: LocalizedText
    hint?: LocalizedText
    /** Column types it can be used with ("date" means date, timestamp and timestamptz). */
    types: ImportColumnType[]
    /** Type chosen by guessing (when every non-empty value satisfies looksLike). */
    guessType: ImportColumnType
    looksLike: (value: string) => boolean
    /** Applied to one value (null for empty; unchanged when it does not match the form). */
    apply: (value: string) => string | null
    /** DuckDB TEMP MACROs (CREATE OR REPLACE TEMP MACRO kz_<id>_...(args) AS expr). Run once per connection. */
    macros: string[]
    /** Template of the normalized VARCHAR expression (DuckDB). A VARCHAR expression goes at SQL_VALUE (e.g. "kz_jp_estat_value({value})"). */
    sql: string
    /** Text given to the AI (English). */
    ai?: string
}

// ------------------------------------------------------------------ Code keys (code_join)

/**
 * Key for joining a code to a boundary (municipality code, postal code). The JS version (normalize) and the PG expression (keySql) must follow the same rule
 * (confirmed by the contract tests).
 * keySql is only a PG expression template (no functions are created, so the user's schema is untouched; the allowed functions and syntax are in plugin-api/sql_allow.ts).
 */
export interface CodeKeyDef {
    id: string
    aliases?: string[]
    label: LocalizedText
    /** Value -> key. null when no key can be made. */
    normalize: (value: string | number | null | undefined) => string | null
    /** Template of the text expression of the key (PG). A text expression goes at SQL_VALUE. */
    keySql: string
    /** From the column name and sample values, whether this looks like a column of this code (guessing tries them in registration order). */
    looksLike: (name: string, values: (string | null)[]) => boolean
    /**
     * Reference data used for the join (the id of a ReferenceKindDef). It joins directly to the code of a boundary (use: "boundary"), or, if via
     * (use: "code_map") is set, first maps the code to a boundary code (target_code) and then joins the boundary (postal code -> municipality).
     * prefix: for a key with no row whose boundary code equals it, use the boundary made by merging the rows whose code starts with the key (and is longer),
     * for hierarchical codes (Population Census small-area KEY_CODE: 5-digit municipality -> the whole municipality, 9-digit town -> the sum of its blocks).
     * Cannot be combined with via.
     */
    reference: { boundary: string, via?: string, prefix?: boolean, master?: CodeKeyMasterDef }
    ai?: string
}

/**
 * Region master used instead when the boundary table (reference.boundary) does not exist (chosen per code key).
 * code_join joins on a key made by applying the code key's keySql (codeKey, defaulting to this key) to the value (code, or extra.<key>; default code)
 * of the simplified geometry of rows at the master's levels. The key must have the same form as the boundary's code (target_code when via is set)
 * (jp: ABR's 6-digit extra.lg_code -> the 5-digit municipality code).
 * The version used is the one valid on the as_of date of the Plan's code_join (otherwise the nearest version with the same key); without as_of,
 * the newest version that has a geometry.
 * Cannot be combined with prefix. Whether the master, levels and codeKey exist is checked by checkPack in the registry.
 */
export interface CodeKeyMasterDef {
    master: string
    levels: string[]
    value?: string
    codeKey?: string
}

// ------------------------------------------------------------------ Grids (grid squares such as Standard Grid Square; the grid geometry of a Plan)

/** Value (grid code) -> polygon. Only for grids that can be built by calculation. The JS version (bounds) and the DuckDB macros (sql) must give the same extent. */
export interface GridDef {
    id: string
    aliases?: string[]
    label: LocalizedText
    hint?: LocalizedText
    /** SRID of the polygon. */
    srid: number
    /** Value -> extent (longitude and latitude). null when the value is not a grid code. */
    bounds: (value: string) => { minX: number, minY: number, maxX: number, maxY: number } | null
    looksLike: (name: string, values: (string | null)[]) => boolean
    /** DuckDB TEMP MACROs. */
    macros: string[]
    /** Template of the polygon expression (DuckDB; NULL when the value is not a grid code). A column expression of any type goes at SQL_VALUE. */
    sql: string
    ai?: string
}

// ------------------------------------------------------------------ Word dictionaries

/** Words that identify column names and table rows. Added to the core's English words. */
export interface RegionWords {
    /** First cell of a total row (matched against the whole cell, ignoring spaces and case). */
    totalRow?: string[]
    /** Starts of note rows (regular expression fragments written to mean the same in RE2 and JS; the core wraps them in ^\s*( ... )). */
    noteRowPatterns?: string[]
    /** Leading minus signs of numbers (the triangle marks used in Japan). */
    minusSigns?: string[]
    /** Column names treated as code columns (matched as words, or contained as substrings). */
    codeColumn?: { tokens?: string[], substrings?: string[] }
    /** Coordinate column names (matched as words, or contained as substrings). */
    axis?: Partial<Record<"lon" | "lat" | "x" | "y", { tokens?: string[], substrings?: string[] }>>
    /**
     * Words read as the date format letter a (AM/PM) (ja_jp: the Japanese words for AM and PM). AM and PM are always read by the core. Case is ignored.
     */
    ampm?: { am?: string[], pm?: string[] }
    /**
     * Words read as the date format letter E (weekday). Seven entries starting from Sunday, each an array of the short and the full names
     * (ja_jp: the one-character, "-yobi" and "-youbi" forms). English weekdays (Sun, Sunday and so on) are always read by the core. Case is ignored.
     */
    weekdays?: string[][]
    /**
     * Words read as the date format letters MMM and MMMM (month names). Twelve entries starting from January, each an array of the short and the full names.
     * English months (Jan, January and so on) are always read by the core. Case is ignored.
     */
    months?: string[][]
    /**
     * Words read as year 1 by the date format letter e (era year); ja_jp has the word for "first year". Numeric years are always read by the core.
     */
    eraFirstYear?: string[]
    /**
     * Characters turned into "-" only when between digits (ja_jp: the long vowel marks; "1", a long vowel mark, "2" becomes "1-2").
     * Affects the hyphen normalizer and the separators of date formats. One character each.
     */
    digitDashes?: string[]
    /**
     * Sets of characters treated as the same when comparing an address with a place name (municipality name), one character each, normalized to the first of the set.
     * ja_jp: [["ke", "small ke", "ga"]] in their Japanese forms (the variants of the "ke" in Kasumigaseki).
     * The core only applies NFKC and removes spaces.
     */
    addressVariants?: string[][]
}

// ------------------------------------------------------------------ Search readings and coordinate notation

/**
 * Reading-based search for the map's search box (Japanese kana). Both the side that builds the name index (town blocks and masters) and the side that
 * looks up input use the same key, so key must be deterministic (the same input always gives the same value).
 * When several packs have one, only the one from the pack that comes first by rank is used. When no pack has one, reading search is not used
 * (the index readings are empty and input is looked up by name only).
 */
export interface SearchReadingDef {
    /** Normalized reading for search (ja_jp: full-width katakana, small kana turned into large kana, no spaces). "" when there is no reading or the value is empty. */
    key: (s: string) => string
    /** Whether the input is written in reading only. Only when true is the reading index also searched. */
    isReading: (s: string) => boolean
}

/**
 * How the map's search box reads coordinates (ja_jp: north latitude, east longitude, degrees-minutes-seconds, the Japanese comma). Returns null when it cannot read the input,
 * and then the next pack and then the core's reader (decimal degrees, N/S/E/W, degree-minute-second marks) are tried. The returned value must be
 * within latitude +/-90 and longitude +/-180 (the core discards it otherwise).
 */
export type CoordinateParser = (raw: string) => { lng: number, lat: number } | null

// ------------------------------------------------------------------ Language ids

/**
 * Shape of a language id (ja_JP, en_US, pt_BR, zh_Hant_TW, es_419). The same shape is used for the directory of UI texts, the user's language
 * and the keys of definition translations.
 * plugin-api/check_ui_texts.ts reads types by stripping them in Node, so it keeps its own copy; harness/check_ui_texts_cases.ts checks the two are the same.
 */
export const LOCALE_ID_RE = /^[a-z]{2,3}(?:_[A-Z][a-z]{3})?(?:_(?:[A-Z]{2}|\d{3}))?$/

// ------------------------------------------------------------------ UI fonts

/** Location of the UI font list JSON (relative to the pack directory). */
export const UI_FONT_FILE_RE = /^data\/ui_fonts\/[a-z0-9][a-z0-9_-]{0,63}\.json$/
/** A font file (woff2; in the same directory as the list JSON). */
export const UI_FONT_FACE_FILE_RE = /^[a-z0-9][a-z0-9._-]{0,127}\.woff2$/
/** Font name (CSS font-family; used inside quotes). */
export const UI_FONT_FAMILY_RE = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,62}$/
/** unicode-range (U+XXXX, U+XXXX-YYYY or U+XX??, separated by commas). */
export const UI_FONT_RANGE_RE = /^U\+[0-9A-Fa-f?]{1,6}(?:-[0-9A-Fa-f]{1,6})?(?:,\s*U\+[0-9A-Fa-f?]{1,6}(?:-[0-9A-Fa-f]{1,6})?)*$/
/** Maximum number of faces in the list JSON. */
export const UI_FONT_FACES_MAX = 2048

/**
 * Fonts for the UI text of the web UI (map fonts are in fonts). A pack puts woff2 files and a list JSON (an array of UiFontFace) in data/ui_fonts/,
 * and the web UI picks them up at build time and registers them with FontFace (with unicode-range, only the ranges of characters that appear on screen are loaded).
 * A pack cannot carry CSS, so it cannot rewrite how the UI looks.
 * The font order is the core's Latin font, then these in declaration order (pack rank).
 */
export interface UiFontDef {
    /** font-family (UI_FONT_FAMILY_RE). */
    family: string
    /** The list JSON (UI_FONT_FILE_RE). */
    file: string
    /** OS fonts placed after this font (ja_jp: Hiragino Sans; UI_FONT_FAMILY_RE). */
    fallbacks?: string[]
}

/** One face in the list JSON (one file per weight and unicode-range). */
export interface UiFontFace {
    /** woff2 file name (UI_FONT_FACE_FILE_RE; in the same directory as the JSON). */
    file: string
    /** 100 to 900. */
    weight: number
    style?: "normal" | "italic"
    /** All characters when omitted. */
    unicodeRange?: string
}

/** Validates the list JSON (shared by the pack checker and the web UI loader). Returns null when valid. */
export const CheckUiFontFaces = (raw: unknown): string | null => {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > UI_FONT_FACES_MAX) { return `must be an array of 1..${UI_FONT_FACES_MAX} faces` }
    for (const [i, f] of raw.entries()) {
        if (typeof f !== "object" || f === null || Array.isArray(f)) { return `[${i}] must be an object` }
        const face = f as Record<string, unknown>
        const extra = Object.keys(face).filter(k => !["file", "weight", "style", "unicodeRange"].includes(k))
        if (extra.length) { return `[${i}] has unknown keys: ${extra.join(", ")}` }
        if (typeof face.file !== "string" || !UI_FONT_FACE_FILE_RE.test(face.file)) { return `[${i}].file must be a .woff2 file name` }
        if (typeof face.weight !== "number" || !Number.isInteger(face.weight) || face.weight < 100 || face.weight > 900) { return `[${i}].weight must be 100..900` }
        if (face.style !== undefined && face.style !== "normal" && face.style !== "italic") { return `[${i}].style must be normal or italic` }
        if (face.unicodeRange !== undefined && (typeof face.unicodeRange !== "string" || face.unicodeRange.length > 65536 || !UI_FONT_RANGE_RE.test(face.unicodeRange))) { return `[${i}].unicodeRange is not a unicode-range` }
    }
    return null
}

// ------------------------------------------------------------------ Eras

/**
 * One era. names are the names read by the date format letters g, gg and ggg, in that order (R, the one-character form, the full name), and start is the
 * start date (Gregorian YYYY-MM-DD). The era lasts until the day before the next era's start (a date outside every era's range does not match).
 */
export interface PackEra {
    names: [string, string, string]
    start: string
}

// ------------------------------------------------------------------ Format readers

/**
 * A reader for a country- or region-specific format. It decides from the file name, the list of zip entries and the first few KB, and returns how to read it
 * (it adds no new import route; it only runs the detection from the existing file intake). The ID becomes the Plan's format as-is (jp.fgd).
 * Currently only one shape exists: a zip that bundles files whose kind is decided by name (Basic Map Information (Kiban Chizu Joho)). Unzipping and child
 * processes are the core's (api) job.
 */
interface ReaderBase {
    id: string
    /** IDs the pack used before (fgd), to map saved Plans. */
    aliases?: string[]
    label: LocalizedText
    /** Extensions of a single non-zip file (".xml"). The head (4 KB of text) is checked with detectHead. */
    extensions: string[]
    detectHead: (head: string) => boolean
    /** Whether the list of paths inside a zip is this format (a table reader may also claim an archive that holds only raster kinds). */
    detectArchive: (paths: string[]) => boolean
    /** File name (may be a path inside a zip) -> this reader's kind (BldA, DEM5A). null when out of scope. */
    classOfName: (name: string) => string | null
    /** Display name of a kind (e.g. "Buildings (BldA)"). */
    classLabel: (cls: string, locale: string) => string
}

export interface TableReaderDef extends ReaderBase {
    kind: "table"
    /** Whether this is a bundled zip whose kinds cannot be told from the name (the contents are opened to decide the kind; the item zips of Basic Map Information). */
    isBundle?: (name: string) => boolean
    /** GDAL drivers (allowed_drivers of ST_Read) and the open settings (open_options). */
    gdal: { drivers: string[], openOptions: string[] }
    /** Contents of one file -> the kinds inside, and a sidecar file to put next to it for GDAL to read (the .gfs of Basic Map Information; the extension starts with "."). */
    scan: (text: string) => { classes: string[], sidecar: { extension: string, content: string } | null }
    /** Kind -> default table name (named by kind, not by zip name: fgd_blda). */
    tableName: (cls: string) => string
}

/** One raster grid file (a lon/lat rectangle; values go row by row from the northwest). */
export interface ReaderGridHeader {
    cols: number
    rows: number
    west: number
    south: number
    east: number
    north: number
    srid: number | null
}

export interface RasterReaderDef extends ReaderBase {
    kind: "raster"
    /** How to choose the default kind (finest first). */
    defaultClass: (classes: string[]) => string | null
    /** Value used where there is no data. */
    nodata: number
    /** One file -> extent and grid (values are not read). Throws when unreadable (the core turns it into unsupported_raster). */
    parseHeader: (text: string) => ReaderGridHeader
    /** One file -> extent and values (float32; nodata where there is no value). Throws when unreadable. */
    parse: (text: string) => ReaderGridHeader & { values: Float32Array }
}

export type ReaderDef = TableReaderDef | RasterReaderDef

// ------------------------------------------------------------------ Open data (scenarios)
//
// A scenario is a data-only manifest (no functions, no SQL). It can be passed as-is as JSON from GET /scenarios, and could later be added
// by placing it in CONFIG_DIR. Roles are expressed by combining parts:
//   columnPreset (column name -> name and code tables), detect (whether a given file matches), acquire (automatic download),
//   plan (initial values of a Plan), provides (reference data).
// Download URLs are templates per scope (acquire.files); the shape of a scope value is given by a regular expression (pattern) and a code key (codeKey).
// At startup the core's ScenarioSchema (zod; unknown fields and functions are not allowed) validates it, and a pack that does not pass is disabled (LoadPacks).
// Regular expressions (pattern, detect.values, columnPreset.patterns.re) must match the whole value (the core wraps them in ^(?: ... )$).
// SECURITY (SSRF, regular expressions): the host of a URL is written statically in the template and must be in hosts (LoadPacks checks this).
// What goes into the {scope id} of a template is only a fixed-list value or a value that passed pattern (plus codeKey). Regular expression ReDoS is checked in human review.

/**
 * License classes. They decide how the screen shows warnings (this is not a legal judgment).
 * public_domain: public domain. open: CC BY, PDL, government standard terms of use. commercial_ok: custom terms that allow commercial use.
 * share_alike: ODbL and CC BY-SA (a processed database must be published under the same license; needs a confirmation checkbox).
 * noncommercial: non-commercial use only (needs a confirmation checkbox). partial: some parts are restricted. usage_dependent: depends on how it is used.
 */
export const LICENSE_CLASSES = ["public_domain", "open", "commercial_ok", "share_alike", "noncommercial", "partial", "usage_dependent"] as const
export type LicenseClass = (typeof LICENSE_CLASSES)[number]

/**
 * One license. It can be given per scope value (in geoBoundaries each country has a different original source and license).
 * It applies in addition to the scenario's licenseClass, license and attribution (those for the data as a whole). Texts are kept in one language, as in the terms.
 */
export interface LicenseDef {
    licenseClass: LicenseClass
    /** Name or text of the license (as written in the terms). */
    license: string
    /** Attribution to show. */
    attribution: string
    /** Page of the license or attribution (http(s) only; shown as a link). */
    url?: string
}

/**
 * Produces the list of scope values from imported reference data. From the rows of reference that match where, it outputs the value of the role value,
 * named by joining the label roles (rows whose current role is empty, that is, not abolished, come first).
 * Without the reference data nothing can be chosen (ABR lot numbers are chosen from the municipalities of the town-block reference data).
 */
export interface ScenarioScopeReferenceList {
    reference: string
    value: string
    label: string[]
    where?: ReferenceFilter
    current?: string
}

/**
 * Produces the list of scope values from a region master (MasterDef); it does not depend on imports.
 * - level: the level to output (an id in the master's levels). An array outputs several levels together (e-Stat and ABR use municipalities and wards of designated cities).
 * - value: what becomes the value. Omitted means code; extra.<key> is that value of the MasterRow extra (ABR's 6-digit lg_code). Rows without a value are not output.
 * - parentScope: the id of another scope in the same scenario. When values are chosen in that scope, only rows whose ancestor (following MasterRow parent) is one of
 *   those rows are output (the values of that scope must be codes of a higher level; wards of a designated city can also be narrowed by the city's parent prefecture).
 * - asOf: output only rows valid on that date (YYYY-MM-DD; e-Stat's 2020 census is 2020-10-01; omitted means today, that is, existing rows).
 * - exclude: values not to output (those for which the distributor has no data; the six villages of the Northern Territories in e-Stat).
 * - expand: the id of a lower level in level. If a chosen value's row has children at this level (as of asOf), downloads replace it with the children's values
 *   (for distributors that have no file for the higher level: e-Stat distributes designated cities only per ward). The list still shows the higher level as it is.
 *   The number of choices (max) is counted by the chosen values, and if both a child and its parent are chosen the same file is fetched only once.
 */
export interface ScenarioScopeMasterList {
    master: string
    level: string | string[]
    value?: string
    parentScope?: string
    asOf?: string
    exclude?: string[]
    expand?: string
}

/**
 * The region master that gives the extent (bbox) of the values of a fixed list (ScenarioScopeDef.bbox). The value is the code of a row at the master's
 * level, or extra.<key> (value; default code), and the bbox is that of the version as of asOf (default today).
 */
export type ScenarioScopeBBoxDef = Pick<ScenarioScopeMasterList, "master" | "level" | "value" | "asOf">

/** The levels of a master list (a single level or an array, as an array). */
export const MasterListLevels = (list: Pick<ScenarioScopeMasterList, "level">): string[] => typeof list.level === "string" ? [list.level] : list.level

/** Shape of a scope id and value (the scopes of a Plan's source; values go into download URLs). */
export const SCENARIO_SCOPE_ID_RE = /^[a-z][a-z0-9_]{0,31}$/
export const SCENARIO_SCOPE_VALUE_MAX = 32
/**
 * Name and value shapes of the URL parts per scope value (the parts of ScenarioScopeDef.values; {scope id.part name} in a template).
 * A value contains no "/" (it fits inside a single path segment). The core applies encodeURIComponent when inserting it.
 */
export const SCENARIO_SCOPE_PART_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/
export const SCENARIO_SCOPE_PART_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

/** Shape of a column name used to filter rows (ScenarioScopeDef.rows): a column name of the original file, quoted as an identifier by the core. */
export const SCENARIO_ROWS_COLUMN_RE = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/

/** Shape of the role names and column names of reference data (PG identifiers; the core quotes them with escapeIdentifier). */
export const REFERENCE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/

/**
 * Conditions on rows of reference data (by column role name). absent means the column is empty (NULL or ''); present means it is not empty.
 * Used by geocoder steps and scope lists (the core builds the SQL).
 */
export interface ReferenceFilter {
    absent?: string[]
    present?: string[]
}

/** A pack's regular expression (matches the whole value; how case is handled is up to the caller). */
export const PackPattern = (pattern: string, flags = ""): RegExp => new RegExp(`^(?:${pattern})$`, flags)

/** A distributor (the first level of "import open data"). */
export interface ScenarioGroupDef {
    id: string
    label: LocalizedText
    /** A distributor shown only while an extension pack (PluginManifest.extension) is enabled (e.g. reference data for precise geocoding). */
    extension?: boolean
}

/**
 * One fixed value of a scope (one entry of ScenarioScopeDef.values, or of a data file list (ScenarioScopeDataList)).
 */
export interface ScenarioScopeValueDef {
    value: string
    label: LocalizedText
    /** License of this value's file (applies in addition to the data's overall license). */
    license?: LicenseDef
    /** Approximate size of this value's file in bytes (used to show the size of the chosen files). */
    approxBytes?: number
    /**
     * URL parts for this value (name -> value; SCENARIO_SCOPE_PART_KEY_RE and SCENARIO_SCOPE_PART_VALUE_RE). Written in the url and entry of files
     * as {scope id.name} (parts not decided by the value, such as the resource UUID of HDX COD-AB or WorldPop's lowercase ISO3).
     * Every value of the scope must have each name that the templates use.
     */
    parts?: Record<string, string>
    /**
     * Extent of this value (longitude and latitude; same notation as PackBBox). If every value of the scope has one, the open data screen lets users
     * choose from the map (tiles of building footprints).
     */
    bbox?: PackBBox
}

/** Location of a data file with a fixed list (relative to the pack directory; a .json under data/). */
export const SCENARIO_SCOPE_DATA_FILE_RE = /^data\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.json$/

/**
 * Keeps a scope's fixed list in a pack data file (for large lists, such as 30,000 building-footprint tiles; it is not put in the web UI bundle).
 * The file (SCENARIO_SCOPE_DATA_FILE_RE) contains an array of ScenarioScopeValueDef (JSON). Only the api reads it; registration puts it into values and
 * runs the same checks as a fixed list (a pack whose file is unreadable or malformed is not loaded). The screen fetches it with GET /scenarios/:id/scopes/:scope.
 */
export interface ScenarioScopeDataList {
    data: string
}

/**
 * A download scope (prefecture, municipality and so on; the scopes of a scenario). Values go into download URLs, so they are strictly checked against a fixed list (values),
 * or against a value shape (pattern, matching the whole value) and, if present, a code key (codeKey: the value must be keyable by the registered code key, that is, its check digit matches).
 * When no scope is chosen, the whole (the whole country) is used.
 */
export interface ScenarioScopeDef {
    /** In the SCENARIO_SCOPE_ID_RE shape. */
    id: string
    label: LocalizedText
    /** Values that can be chosen (a fixed list; up to SCENARIO_SCOPE_VALUE_MAX characters each; for a large list, use data in list to put it in a data file). */
    values?: ScenarioScopeValueDef[]
    /**
     * The list of values when there is no fixed list (GET /scenarios/:id/scopes/:scope). It comes from imported reference data (reference),
     * or from a region master (master), or from a fixed list in a pack data file (data; handled like values).
     */
    list?: ScenarioScopeReferenceList | ScenarioScopeMasterList | ScenarioScopeDataList
    /**
     * The region master that gives the extent (bbox) of the values of a fixed list (values), used to zoom the small map of the scope field to the chosen range.
     * The extent of list.master values is returned together with the list without writing this.
     */
    bbox?: ScenarioScopeBBoxDef
    /** Shape of a value (regular expression; required when there are no values). */
    pattern?: string
    /** The value must be keyable by this code key (the id of a CodeKeyDef). */
    codeKey?: string
    /** Description shown under the choice field. */
    hint?: LocalizedText
    /** At least one must be chosen (for data with no whole-area file). */
    required?: boolean
    /** Maximum number of values that can be chosen. */
    max?: number
    /**
     * Instead of choosing which file to fetch, filter the rows of the fetched file by this column's value (for Natural Earth, a single world-wide file, by country).
     * Only rows that match one of the chosen values are imported (all rows when none is chosen). The core builds the SQL (the column name is an identifier,
     * the values are literals after validation). This scope cannot be used with each or onlyIfEmpty of files.
     */
    rows?: { column: string }
}

/**
 * Template of a file to download (a URL template per scope).
 * - Without each, it is one file. With each (a scope id), it is one file per value chosen in that scope ({scope id} in url and entry becomes the value,
 *   and {scope id.name} becomes the matching part of that value's parts).
 * - A scope other than each can also appear as {scope id} or {scope id.name} if exactly one value must be chosen (required with max: 1, or a fixed list)
 *   (the year of WorldPop's per-country file).
 * - When the each scope is not chosen: ifEmpty "all" uses every value of the fixed list, and "skip" (the default) fetches nothing.
 * - onlyIfEmpty (a scope id): fetched only when that scope is not chosen (the whole-country file).
 */
export interface ScenarioFileDef {
    /**
     * https://<one of hosts>/... . {each scope id} may be written in the path or query (not in the host; the core applies encodeURIComponent to the value).
     * A URL decided by the query (e-Stat's `.../data?statsId=...&code={pref}`) has no extension in its path, so if what is fetched is a zip it is treated as a zip.
     */
    url: string
    /**
     * The target inside the zip (the .shp of a Shapefile, or a CSV). A Shapefile Plan may use `*` (matches any number of characters, including "/"), and every matching .shp is imported
     * (for a zip with per-municipality files whose names cannot be listed: National Land Numerical Information A09, `.../shp_file/*.shp`). entry_not_found when nothing matches.
     */
    entry: string
    /** A position reference joined to the main file (ABR's _pos). Joined with the keys of plan.join. */
    part?: "pos"
    each?: string
    ifEmpty?: "skip" | "all"
    onlyIfEmpty?: string
    /**
     * Fetch this file only for these values of each (values from the scope's fixed list; ifEmpty: "all" also uses only these). Lets templates be written separately
     * when the year of the edition or the inner hierarchy differs by value (National Land Numerical Information W05: W05-06 to 09 per prefecture).
     */
    only?: string[]
}

/** Automatic download (optional; without it there is only guidance and passing files). */
export interface ScenarioAcquireDef {
    /** Hosts that may be fetched (every URL in files must be in this list; it becomes the allow-list of safe_fetch). */
    hosts: string[]
    /** Download scopes (only the whole when omitted). */
    scopes?: ScenarioScopeDef[]
    files: ScenarioFileDef[]
    /** Approximate size of the whole in bytes. */
    approxBytes: number
    /** Treat a zip with no contents as a download failure (e-Stat returns an empty zip with 200 even for a code that does not exist). */
    emptyZipIsError?: boolean
}

/** One file to download (a template after expansion). */
export interface ScenarioDownload {
    url: string
    entry: string
    part?: "pos"
}

/** SRID to convert to on import (same as a Plan's transform_srid; currently only 4326). */
export type ScenarioTransformSrid = 4326 | null

/**
 * The geometry of a scenario's plan (same shape as a Plan's geometry; every kind of Plan can be expressed).
 * When native's srid is null, the file's value (.prj and so on) is used. Without transform_srid there is no conversion.
 */
export type ScenarioGeometryDef =
    | { type: "none" }
    | { type: "native", column: string, srid: number | null, transform_srid?: ScenarioTransformSrid }
    | { type: "xy", x: string, y: string, srid: number, column: string, transform_srid?: ScenarioTransformSrid }
    | { type: "wkt" | "wkb" | "geojson", source: string, srid: number, column: string, transform_srid?: ScenarioTransformSrid }
    | { type: "grid", source: string, grid: string, column: string }
    | { type: "code_join", source: string, code: string, column: string, transform_srid?: ScenarioTransformSrid, as_of?: string }
    | {
        type: "geocode", geocoder: string, sources: string[], column: string,
        level_column?: string | null, address_column?: string | null, transform_srid?: ScenarioTransformSrid,
    }

/** Date and time format specification (same as a Plan column's date_format). */
export interface ScenarioDateFormatDef {
    patterns: string[]
    year?: number | "import"
    unmatched?: "error" | "null" | "today" | "now" | { value: string }
}

/**
 * A column of a scenario's plan (same shape as a Plan's columns). normalize is one of the core's normalizers (CORE_COLUMN_NORMALIZERS) or the id of a pack
 * NormalizerDef (such as us.acs_value, which empties the annotation values of ACS). When type is null (omitted), it is left to inference. A column with include false is not imported.
 */
export interface ScenarioColumnDef {
    source: string
    name: string
    type?: ImportColumnType | null
    include?: boolean
    normalize?: string[]
    timezone?: string
    date_format?: ScenarioDateFormatDef
    label?: string | null
}

/**
 * Initial values of a Plan (optional). Except defaultTable, fileImportable, join, indexes and geometryWithReference, they go into the Plan as they are
 * (the core fills source, target and scenario); the content is checked by Plan validation.
 * It can hold every table item of a Plan, so a scenario that a user saved can be written out and used here as it is.
 */
export interface ScenarioPlanDef {
    format: string
    encoding?: string
    /** Read range of a spreadsheet (sheet name of an xlsx, and a range in A1 notation). */
    sheet?: string
    range?: string
    header_rows?: number
    /** Rows to exclude (total and note rows; spreadsheets). */
    exclude_rows?: ("total" | "note")[]
    /**
     * When omitted, the original columns are imported with their names and types (for files whose number of columns varies, or that have many columns).
     * Reference data (provides) and dissolve use column names, so for them it cannot be omitted.
     */
    columns?: ScenarioColumnDef[]
    /** How to write column names when columns is omitted. lower lowercases letters (L01_001 -> l01_001, which needs no quotes in SQL). Cannot be written together with columns. */
    column_case?: "lower"
    /** When there are multiple inputs, add the column kz_source holding the origin of each row (the file name or layer name inside the zip). */
    source_column?: boolean
    geometry: ScenarioGeometryDef
    /**
     * Geometry to use when reference data exists (code -> boundary; a Plan's geometry code_join). When the Plan is built, if the reference data tables for code
     * (the id of a CodeKeyDef; the boundary and, if present, via) exist and can be read, this is used instead of geometry. Otherwise geometry is used
     * (geometry can be added later). source is an original column name (it must exist in columns, if columns is given). Example: e-Stat statistics table KEY_CODE -> small-area boundary.
     */
    geometryWithReference?: { type: "code_join", source: string, code: string, column: string }
    /** Columns of value code -> name (a Plan's lookups; embeds the code table). */
    lookups?: { source: string, name: string, values: Record<string, string>, label?: string }[]
    dissolve?: { by: string[] }
    /** Split by world grid square (a Plan's split). */
    split?: { level: number, max_vertices?: number, code_column?: string, part_column?: string }
    /** Whether this is a table that keeps history (append; plain when omitted). append requires key_columns. */
    table_mode?: "plain" | "append"
    key_columns?: string[]
    /** Default name of the destination table. */
    defaultTable: string
    /** Whether a user can import by passing a file they downloaded (the route for closed networks; a pair of main file and position reference, such as ABR, is automatic download only). */
    fileImportable: boolean
    /**
     * Joins the main file and the position reference (part: "pos") files by keys, and adds the numeric columns of the position reference (ABR).
     * When several position references have the same key, they are averaged.
     */
    join?: { keys: string[], columns: string[] }
    /** Indexes to create on the imported table (lists of columns; only those among the imported columns). */
    indexes?: string[][]
    /**
     * A Plan's transform (one DuckDB SELECT; it refers to the read result as source). It passes the same checks as a transform a user writes
     * (shared/ingest/transform.ts). columns and geometry are written with the transform's output column names. Use it to open one row into several rows
     * (the left and right sides of ADDRFEAT), to add columns or to drop rows. How values are read is left to the normalize of columns (the contract tests confirm it matches JS).
     */
    transform?: { sql: string }
}
/** The part of the initial values of a Plan that goes into the Plan as it is. */
export type ScenarioPlanPart = Omit<ScenarioPlanDef, "defaultTable" | "fileImportable" | "join" | "indexes" | "geometryWithReference">

/** Resampling of a raster (same as a Plan's resampling). */
/**
 * Items of a plan that are written but still left for the user to decide (ScenarioDef.ask). An item written in plan is fixed; an item not written is
 * guessed from the file and asked on the destination step. Items listed in ask can be changed there, with the written value as the initial value.
 * The destination table name (defaultTable) is always only an initial value, so it is not listed. format, transform and join are fixed
 * (changing them would make the other plan items inconsistent).
 */
export const SCENARIO_ASK_KEYS = ["encoding", "header_rows", "columns", "column_case", "geometry", "dissolve", "indexes"] as const
export type ScenarioAskKey = (typeof SCENARIO_ASK_KEYS)[number]

export const SCENARIO_RASTER_RESAMPLINGS = ["auto", "nearest", "bilinear", "cubic", "average", "mode"] as const

/**
 * Initial values of the Plan of a raster scenario (the Plan is kind: "raster"; it builds a COG for the map and registers it in the records).
 * Cannot be written together with plan. One file is imported, so acquire has one file, and the each scope is one with required and max: 1
 * (one file per scope value = one file per import). The default display name is built by the screen from the title and the chosen scope value.
 */
export interface ScenarioRasterDef {
    /** Raster format (geotiff and so on). */
    format: string
    /** Source CRS (the file's value when omitted). */
    srid?: number
    /** Resampling (auto when omitted). */
    resampling?: (typeof SCENARIO_RASTER_RESAMPLINGS)[number]
    /** Whether a user can import by passing a file they downloaded. */
    fileImportable: boolean
}

/**
 * Whether a given file belongs to this scenario (when it does, "import as reference data" is offered). All conditions must hold.
 * columns means every column name (case-insensitive) is present; values means the sample values of a column (trimmed) match the regular expression.
 */
export interface ScenarioDetectDef {
    formats?: string[]
    columns: string[]
    /** The number of columns is exactly this (a CSV with no header). */
    columnCount?: number
    /** There is a geometry column. */
    geometry?: boolean
    values?: Record<string, string>
}

export interface ColumnPresetColumn {
    /** Original column name (case-insensitive). */
    source: string
    name: string
    /**
     * Name shown alongside (in the language of the original data). A trailing parenthesized part is treated as an explanation and is dropped from the column header of the table view
     * (a header with a parenthesized note keeps only the part before it). Do not put in parentheses a word that would make the name the same as another column when dropped, or that is needed to tell columns apart.
     * Write units in unit, not in parentheses.
     */
    label: string
    /** Unit of the value (km2, m, % and so on). Shown in parentheses after the name in the header. */
    unit?: string
    codes?: Record<string, string>
    /** A code column (kept as text even when the values are digits). */
    code?: boolean
}

/**
 * Column preset (National Land Numerical Information N03_001 -> prefecture_name and so on). Matched from the column names of a file the user passes.
 * When a code table (codes) exists, the Plan's lookups add a name column (the code column is kept).
 * patterns are for numbered attributes (P11_003_01 -> route_01). re is a regular expression for the original column name (case-insensitive); $1 in name and label is the first group.
 */
export interface ColumnPresetPart {
    columns: ColumnPresetColumn[]
    patterns?: (Omit<ColumnPresetColumn, "source"> & { re: string })[]
}

/**
 * Guidance for data that is downloaded by hand: from the distributor's entry page to handing the downloaded file to kazamap.
 * Steps are detailed (button names, items to choose, even the file name that is downloaded). Update when the distributor's screen changes. http(s) URLs in the text become links on screen.
 */
export interface ScenarioGuideDef {
    /** Entry page of the distributor (the download page; https). */
    url: string
    /** Numbered steps (one entry per step). */
    steps: LocalizedText[]
    /** The file to pass (an example of the downloaded file name; whether it can be passed as it is or needs unpacking). */
    file?: LocalizedText
    /** Cautions (expiry, size, opening in the usual browser and so on). */
    notes?: LocalizedText[]
}

/** Guidance for user registration (for data that needs a sign-in; collapsed on screen so it does not bother people who are already registered). */
export interface ScenarioRegistrationDef {
    /** Registration page (https). */
    url: string
    /** Heading of the collapsed section (e.g. "First time? Register (free, about 5 minutes)"). */
    summary: LocalizedText
    steps: LocalizedText[]
    /** Cautions such as expiry (an account of Basic Map Information is deleted after 366 days). */
    notes?: LocalizedText[]
}

/**
 * A heading row above the column headers of the table view. columns are column names after import, and only columns that sit next to each other in the table
 * are merged under one heading (the column order is not changed; a column that is missing or renamed stays without a heading).
 */
export interface ScenarioColumnGroupDef {
    label: LocalizedText
    columns: string[]
}

/**
 * The manifest of one open data scenario: common fields (id to homepage) plus a combination of the parts it has. acquire needs plan.
 * Texts (title, publisher) are LocalizedText; license and attribution texts are kept in one language as in the terms (translating would change the meaning).
 */
export interface ScenarioDef {
    id: string
    /** Distributor (the id of a ScenarioGroupDef). */
    group: string
    /** Shown on screen only while an extension pack (PluginManifest.extension) is enabled (reference data for precise geocoding; per group, see ScenarioGroupDef.extension). */
    extension?: boolean
    title: LocalizedText
    /** Description shown when it is chosen (uses and combinations). */
    hint?: LocalizedText
    publisher: LocalizedText
    /** Version of the data (reference date and so on). Only the latest version is kept. */
    version: string
    licenseClass: LicenseClass
    license: string
    /** Attribution to show (kept in the metadata of the imported table). */
    attribution: string
    homepage: string
    /**
     * Policy on national borders and disputed lines (effective control, the UN view, per-country claims and so on). Write it for data that has boundaries.
     * Shown where the attribution and license are shown on screen.
     */
    boundaryPolicy?: LocalizedText
    columnPreset?: ColumnPresetPart
    detect?: ScenarioDetectDef
    acquire?: ScenarioAcquireDef
    plan?: ScenarioPlanDef
    /**
     * Items of plan that are written but left for the user to decide (SCENARIO_ASK_KEYS). Only items written in plan can be listed (items not written are asked anyway).
     * Reference data (provides) uses fixed columns, geometry and grouping, so columns, column_case, geometry and dissolve cannot be listed.
     */
    ask?: ScenarioAskKey[]
    /** A raster scenario (used instead of plan; the Plan is kind: "raster"). */
    raster?: ScenarioRasterDef
    /**
     * A whole scenario (how to read every table obtained by sorting a zip). Used instead of plan (exactly one of the two).
     * Paired with seriesRules (sorting), it applies a reading to each sorted table either by rule (which entry of groups made it) or by match (format and column names).
     * Only for file and URL import (each plan's fileImportable is true); it cannot be combined with acquire, ask, raster, provides or detect.
     * Each plan also cannot have join or geometryWithReference.
     */
    tables?: ScenarioTableDef[]
    /**
     * Reference data (the reference of code_join, geocode and SRID scoring; the id of a ReferenceKindDef = a key of import.reference in app.yaml). A normal table when absent.
     * It must be a kind that is registered (LoadPacks checks this).
     */
    provides?: { reference: string }
    /** Guidance for downloading by hand (shown when there is no automatic download, or when it is turned off for a closed network). */
    guide?: ScenarioGuideDef
    /** Guidance for user registration (together with guide). */
    registration?: ScenarioRegistrationDef
    /**
     * Notices that must be passed on (duties such as telling end users the nature of the data, or "cannot be used as a basis for an important matters explanation"; separate from the license class).
     * Shown on screen when the scenario is chosen (recording them on the imported table is not done yet).
     */
    notices?: LocalizedText[]
    /**
     * Heading rows. Written for tables where the same items repeat per year or per category (statistics tables, yearly columns). They are not kept on the imported table;
     * the screen looks them up from the scenario of the source (properties.source), so removing the pack or the scenario leaves the columns without headings.
     */
    columnGroups?: ScenarioColumnGroupDef[]
    /**
     * Display names of columns (column name after import -> text). Shown in the table view's header, with the column name small below it.
     * A column without one uses the label of columnPreset (looked up by the original column name or the matched name), and if there is none, only the column name.
     * A column under a heading row should have a short text that does not repeat the heading.
     */
    columnLabels?: Record<string, LocalizedText>
    /**
     * Rules for bundling (which files in a zip become one table, what is unchecked first in the sorting step, and how the sorting step folds them).
     * When a user chooses this scenario at the import entry and then passes a zip, it is used for the sorting step. How tables are read and their columns are tables' job.
     * Only allowed together with tables (a one-table scenario, that is, a plan, does not take it).
     */
    seriesRules?: ScenarioSeriesRulesDef
}
/**
 * One table of a whole scenario (ScenarioDef.tables). Exactly one of rule and match is set.
 * - rule: which entry of seriesRules.groups made the table (the same rule appears only once). The reading is applied to a table made by that rule whatever its name (series) is
 *   (if the format differs from plan.format it is not applied; that is the automatic check).
 * - match: a condition for tables not made by a rule. Applied when the format is the same and every column in columns (original column names) is in the file (when several match, the earlier one in order).
 */
export interface ScenarioTableDef {
    rule: number | null
    match: ScenarioTableMatchDef | null
    plan: ScenarioPlanDef
}
/** ScenarioTableDef.match: the file format and column names to match (with several files, columns present in all of them). */
export interface ScenarioTableMatchDef {
    format: string
    columns: string[]
}
/**
 * Bundling rules (same shape as the core's ImportSeriesRules in shared/ingest/series.ts; the JSON of "load bundling rules" in the sorting step is the same).
 * groups are applied from the top and the first match is used (when none matches, automatic detection is used). A series of null means not bundled.
 */
export interface ScenarioSeriesRulesDef {
    version: 1
    /** Default of how the sorting step folds entries (series or folder). */
    fold?: "series" | "folder"
    /** Entries unchecked from the start in the sorting step (globs of paths inside the zip). */
    exclude?: string[]
    groups?: ({ match: string, series: string | null } | { match_re: string, series: string | null })[]
}
/** A scenario that has initial values of a Plan (one that can be found by the Plan's scenario.id). */
export type PlanScenarioDef = ScenarioDef & { plan: ScenarioPlanDef }
/** A scenario that can be downloaded automatically. */
export type AcquireScenarioDef = PlanScenarioDef & { acquire: ScenarioAcquireDef }
/** A raster scenario (one that can be found by the Plan's scenario.id). */
export type RasterScenarioDef = ScenarioDef & { raster: ScenarioRasterDef }

/** A column preset (built by registration from the manifest's columnPreset; regular expressions are compiled). */
export interface ColumnPresetDef {
    id: string
    title: LocalizedText
    columns: ColumnPresetColumn[]
    patterns?: (Omit<ColumnPresetColumn, "source"> & { re: RegExp })[]
}

// ------------------------------------------------------------------ Reference data kinds

/**
 * Column roles the core needs to build SQL, per use (the keys of columns).
 * - boundary: code -> boundary (the boundary of code_join, and the area for SRID scoring). prefecture_name, municipality_name and ward_name are optional (shown in scoring;
 *   when municipality_name and ward_name exist, the code of a designated city that has no row of its own is built by merging its wards; this is the Japanese N03 rule, still kept in the core).
 * - code_map: code -> the code of a boundary (postal code -> municipality code).
 * - geocode: geocoder dictionaries and representative points (the other roles are used by the geocoder's declaration).
 */
export const REFERENCE_USES = {
    boundary: { required: ["code", "geometry"], optional: ["prefecture_name", "municipality_name", "ward_name"] },
    code_map: { required: ["code", "target_code"], optional: [] },
    geocode: { required: ["geometry"], optional: [] },
} as const satisfies Record<string, { required: string[], optional: string[] }>
export type ReferenceUse = keyof typeof REFERENCE_USES

/**
 * A kind of reference data (a key of import.reference in app.yaml, a key of references in GET /imports/targets, and provides of a scenario).
 * It reads an imported table (in the user's schema) with the effective role's privileges. The column names must be as in columns (role -> column name)
 * (also when app.yaml points at another table; importing through a scenario gives matching columns). Keys the pack used before (municipality, abr_town and so on) are aliases.
 */
export interface ReferenceKindDef {
    id: string
    aliases?: string[]
    label: LocalizedText
    use: ReferenceUse
    /** Role -> column name (REFERENCE_NAME_RE shape; the geometry role is the geometry column). */
    columns: Record<string, string>
    /**
     * Uses the same table as another kind (an id in the same build). Example: the ZCTA boundary also serves the geocoder's ZIP level.
     * When app.yaml's import.reference has no key for this kind, it points at that kind's table. The scenario that imports it is also that kind's.
     * The target kind must not have sameTableAs itself (one level only), and the columns must exist in that kind's table (the columns of the importing scenario).
     */
    sameTableAs?: string
}

// ------------------------------------------------------------------ Geocoders
//
// The unit of replacement is "address -> build pg_temp.kz_geocode (k, g, level, address)" (GeocodeProvider; api manager/ingest/geocode.ts).
// A geocoder that imports reference data into PG and looks it up (such as ABR, a dictionary of points) has a pack supply the following two things, and the core builds the SQL (a pack has no SQL):
//   1. Address parsing (createParser: JS that does not depend on Node APIs. The dictionary is rows of reference data, read little by little per partition such as municipality).
//   2. Steps that look up coordinates (steps: from the top, match the parsed fields against the columns of reference data, and use the precision, point and address of the first step that finds a point).
// Step kinds are a point dictionary (point: first, centroid) and interpolation of house number ranges (point: range; US TIGER ADDRFEAT).
// A geocoder that queries an external API needs a different kind added to the core.

/**
 * Common coarseness of precision (steps of different regions are aligned for comparison and aggregation; coarse to fine).
 * admin1: prefecture or state. admin2: municipality or county. locality: oaza or town. sublocality: chome or koaza. street: street (the centroid of a street's line, US).
 * block: city block. address: residential address or lot number.
 */
export const GEOCODE_RANKS = ["admin1", "admin2", "locality", "sublocality", "street", "block", "address"] as const
export type GeocodeRank = (typeof GEOCODE_RANKS)[number]

/** One precision level. id is the value stored in the precision column of the user's table (jp.pref and so on; values the pack used before are aliases). */
export interface GeocodeLevelDef {
    id: string
    aliases?: string[]
    rank: GeocodeRank
    label: LocalizedText
    /**
     * Hidden by default in the screen's precision list and openable on request (an entry for people who bring fine-grained reference data).
     * A level with no steps (only the frame) is declared by the extension pack that brings that data.
     */
    advanced?: boolean
}

/**
 * Value of an address or a parsed field ({ field } is a parsed field; a string is used as it is). { column } is a column (role) of the reference data row that matched in a step
 * (empty string when empty), used to output the original name instead of a normalized field (the US street name Spring St).
 * In a centroid step it is the smallest value among the matching rows. It cannot be written in a master step.
 */
export type GeocodePart = string | { field: string } | { column: string }

/**
 * One step that looks up coordinates (the common part). For an address whose match fields are all non-empty, it uses rows of reference where the match columns
 * equal the fields, where holds, and the geometry is not empty.
 */
interface GeocodeStepBase {
    /** Precision (an id of levels), or a parsed field (precision changes per row; the field value must be an id of levels). */
    level: string | { field: string }
    /** A kind of reference data or the id of a region master (one of GeocoderDef.references). */
    reference: string
    /** [parsed field, role of the reference data column]. */
    match: [string, string][]
    where?: ReferenceFilter
    /** The matched address (joined parts). */
    address: GeocodePart[]
}

/**
 * Point dictionary step. first takes one row (rows whose current column is empty, that is, not abolished, come first). centroid takes the centroid of the matching rows.
 * surface takes a point inside the area of one row (ST_PointOnSurface; a coarse step that points at a boundary polygon, such as US ZIP, city and state).
 * A step that looks up a region master (GeocodeMasterReference) can only be first (the master's representative point, decided with ST_PointOnSurface when the master is built).
 */
export interface GeocodePointStepDef extends GeocodeStepBase {
    /** Role of a column such as the abolition date. With only, only rows where it is empty are used (otherwise empty rows come first). Cannot be written in a master step. */
    current?: { role: string, only?: boolean }
    point: "first" | "centroid" | "surface"
}

/** Maximum distance in meters to offset from the line. */
export const GEOCODE_RANGE_OFFSET_MAX = 100

/**
 * Step that interpolates over a house number range. A row of the reference data is one side of a line (left and right are opened into separate rows), and its geometry is a line.
 * The first part of a house number (the 33 of Queens' 33-01) is handled by splitting into two steps: one with the first part goes in match,
 * and one without it uses absent in where to limit to rows whose first part is empty, and number is a field that has a value only when the parse has no first part
 * (so an address with a first part never hits a range without one).
 * The house number (digits only) is interpolated along the line of the row whose range from..to (either order) contains it and whose parity matches, choosing the narrower range
 * (t = (number - from) / (to - from); from = to is 0.5. TIGER from and to follow the direction the line was drawn).
 * With offset, the point is shifted by that many meters to the left (side L) or right (R) of the line (even if the SRID of the reference data is not lon/lat, it shifts after converting to 4326 and converts back).
 * A MultiLineString is joined into one with ST_LineMerge. Joining parts of mixed direction can flip the direction of the line (depending on the GEOS implementation),
 * and then both the interpolated position and the left/right side are reversed (do not change the direction of the reference data's lines).
 */
export interface GeocodeRangeStepDef extends GeocodeStepBase {
    point: "range"
    range: {
        /** Parsed field (house number; a string of digits only; addresses of other forms are not looked up by this step). */
        number: string
        /** Column role (integer column). */
        from: string
        to: string
        /** Column role (O or E, case-insensitive; B, empty or other values ignore parity). */
        parity?: string
        /** Column role (L or R = left or right of the direction the line was drawn, case-insensitive; other values do not shift). */
        side: string
        /** Distance in meters to shift from the line (0 is on the line; up to GEOCODE_RANGE_OFFSET_MAX). */
        offset: number
    }
}

/** One step that looks up coordinates. */
export type GeocodeStepDef = GeocodePointStepDef | GeocodeRangeStepDef

/** Reference data a geocoder uses (an imported table; the id of a ReferenceKindDef with use: "geocode"). */
export interface GeocodeKindReference {
    kind: string
    required: boolean
    /** When it is missing, the screen recommends importing it. */
    recommended?: boolean
}

/**
 * A region master a geocoder uses (a copy of region_masters in the system schema; it exists whenever the pack is enabled, without the user importing anything).
 * It reads rows at the levels that are valid on the master's today (MasterDef.timeZone) and have a representative point (MasterRow.point). The column roles
 * a step's match can use are code and extra.<key> (MasterRow.extra; MASTER_NAME_RE shape). When reading several levels, the match keys must not collide between levels.
 */
export interface GeocodeMasterReference {
    master: string
    levels: string[]
    required: boolean
}

export type GeocodeReference = GeocodeKindReference | GeocodeMasterReference

/** One row of a reference data dictionary (role -> value; read as text). */
export type GeocodeDictionaryRow = Record<string, string | null>

/** An address parser (one per geocoder import run or sample check). */
export interface AddressParser {
    /** Partitions to read for parsing an address (such as a municipality code; decided from the base rows only). */
    partitions: (address: string) => string[]
    hasPartition: (key: string) => boolean
    /** Adds the rows of a partition (all rows of that partition; also called with 0 rows). */
    addPartition: (key: string, rows: GeocodeDictionaryRow[]) => void
    /** Address -> parsed fields (GeocoderDef.fields; a value is a non-empty string or null). Not called for an empty address. */
    parse: (address: string) => Record<string, string | null>
}

/**
 * One town block or house number to put into the search box's "build" (one row of geocode_places in the system schema).
 * level is a geocoder level id. code is unique within the level (parentCode is the code of the upper level; omit when absent). name is the full name as an address.
 * nameLocal is its own name (oaza, town and so on; omit when absent). kana and kanaLocal are their readings (kana, if any; hiragana, katakana or half-width all work,
 * and the api normalizes them with SearchKanaKey; omit for a row without a reading, which then cannot be found by reading).
 * The point is the imported coordinate (the import load converts it to 4326).
 */
export interface GeocodePlace {
    level: string
    code: string
    parentCode?: string
    name: string
    nameLocal?: string
    kana?: string
    kanaLocal?: string
}

/** Source of town blocks and house numbers for the search box (one row of a scenario -> one entry; null for a row not used. A pack has only declarations and pure functions, no SQL). */
export interface GeocodeSearchPlaceDef {
    /** Id of the scenario to take (it must have coordinates). */
    scenario: string
    /** One row of the scenario (column name -> string or null) -> one entry for search. */
    place: (row: Record<string, string | null>) => GeocodePlace | null
}

export interface GeocoderDef {
    id: string
    aliases?: string[]
    /** Name (the source of the fine-grained reference data; shown while an extension pack is enabled, or when standardLabel is absent). */
    label: LocalizedText
    /**
     * Name used when no extension pack is enabled (such as "Japanese addresses"). The standard reaches only the coarse levels of the region master,
     * so the name of the fine-grained reference data (label) is not shown.
     */
    standardLabel?: LocalizedText
    /** Description shown when an address column is chosen (how lot numbers are handled and so on). */
    hint?: LocalizedText
    /**
     * Guidance for an address whose parsed field is empty (for US addresses without a ZIP, the result stops at the city, for example).
     * The screen's sample check shows the number of addresses with an empty field together with hint (field is one of fields).
     */
    missingHints?: { field: string, hint: LocalizedText }[]
    /** Precision levels (coarse -> fine; the order for display and aggregation). */
    levels: GeocodeLevelDef[]
    /**
     * Reference data used (the id of a ReferenceKindDef with use: "geocode") or region masters. The first must be required (the dictionary's reference data, if any).
     * One that is not required is not used by its steps when it is missing or unreadable (precision gets coarser). With recommended, the screen recommends importing it when missing
     * (a route that is chosen for import, such as lot numbers, does not get this). The SRID of points must be the same among imported reference data. The SRID of the result is that of the
     * earlier one in references among the imported reference data (4326 if none), and points of masters (4326) are converted to it.
     */
    references: GeocodeReference[]
    /**
     * Dictionary: reads the columns (roles) of reference (the imported reference data kind; it must be in references) as text. base is the rows read first,
     * and partition is the rows read per partition. When reference is absent (not imported), createParser is called with empty rows and partitions is not used.
     * Omit it for geocoders whose parsing needs no reference data rows (the US).
     */
    dictionary?: { reference: string, columns: string[], base: ReferenceFilter, partition: { role: string, where: ReferenceFilter } }
    /** Parsed fields (they become columns of a temp table; REFERENCE_NAME_RE shape; k cannot be used). */
    fields: string[]
    createParser: (base: GeocodeDictionaryRow[]) => AddressParser
    /** Steps that look up coordinates (from the top; fine -> coarse). */
    steps: GeocodeStepDef[]
    /** Source of town blocks and house numbers for the search box's "build". Without it nothing can be built (lookup uses the master's names only). */
    searchPlaces?: GeocodeSearchPlaceDef[]
    /** From the column name and sample values, whether this looks like an address column (guessing). */
    looksLike?: (name: string, values: (string | null)[]) => boolean
    ai?: string
}

// ------------------------------------------------------------------ Region masters
//
// Lists of administrative divisions (Japanese prefectures, municipalities and wards of designated cities; US states, counties and so on). A pack has a data file (JSON Lines),
// and the core (api) copies it into region_masters in the system schema (it is reloaded when the file's sha256 differs). Scope lists (ScenarioScopeMasterList) and others read it.
// The file is read only by the api (it is not put in the web UI bundle and is not imported from shared).

/** Shape of a master level id and of an extra key. */
export const MASTER_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
/** Shape of the code of a master row (letters, digits and . _ -; up to 64 characters). */
export const MASTER_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
/** Location of a master data file (relative to the pack directory; a .jsonl under data/). */
export const MASTER_FILE_RE = /^data\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.jsonl$/
/** A date (YYYY-MM-DD). */
export const MASTER_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** A simplified polygon (base64 of TWKB). */
export const MASTER_GEOMETRY_RE = /^[A-Za-z0-9+/]+={0,2}$/

/** One region master (the masters of a RegionPack). */
export interface MasterDef {
    /** <pack>.<name> (jp.area and so on). Referred to by name from scope lists and code keys. */
    id: string
    label: LocalizedText
    /** Levels (from the top: prefecture -> municipality -> ward and so on; id is in the MASTER_NAME_RE shape). A row carries a level id. */
    levels: { id: string, label: LocalizedText }[]
    /** Data file (MASTER_FILE_RE shape; each line is the JSON of a MasterRow). */
    file: string
    /** Attribution (shown in NOTICE and on screen). asOf is the date of the data (YYYY-MM-DD). */
    source: { name: LocalizedText, license: string, attribution: string, asOf: string }
    /**
     * Rule for joining a name with its ancestors' names in scope lists and similar (locale -> separator and order. top_down joins from the top level
     * ("Shizuoka-ken Hamamatsu-shi Naka-ku" in Japanese), bottom_up from the bottom level ("Naka-ku, Hamamatsu-shi, Shizuoka-ken")). A locale without one joins from the top with a half-width space.
     */
    nameJoin?: Record<string, MasterNameJoin>
    /**
     * Time zone that decides "today" (an IANA name such as Asia/Tokyo; UTC when omitted). The default asOf of scope lists, SRID scoring, the default as_of of code_join,
     * and the abolition of a join estimate are all judged with the versions valid on today in this time zone (the date of a merger or split is a date in that country).
     */
    timeZone?: string
    /**
     * Order of the child list (the scope tree and the region choice). code: by code (for codes whose order is the convention, such as the Japanese local government codes);
     * name (when omitted): by name in the display language.
     */
    childOrder?: "code" | "name"
}

/** How to join names (MasterDef.nameJoin). */
export interface MasterNameJoin {
    separator: string
    order: "top_down" | "bottom_up"
}

/** One line of a master data file. */
export interface MasterRow {
    /** Level id (one of MasterDef levels). */
    level: string
    /** Unique within the level (the same code may appear on several rows if their validity periods do not overlap; a zero-length version may have the same start date as the next version). */
    code: string
    /** Code of the parent (it must be in one of the upper levels; for a municipality of a prefecture, the 2-digit prefecture code). The top level has none. */
    parent?: string
    /** Name (locale -> name; en_US is romanized; kana goes in extra.kana). */
    name: LocalizedText
    /** Start date (YYYY-MM-DD; "from long ago" when absent). */
    validFrom?: string
    /** End date (the day of the change; half-open interval [validFrom, validTo); still existing when absent; the same day as validFrom is a zero-length version). */
    validTo?: string
    /**
     * Extent (EPSG:4326; PackBBox): one [west, south, east, north] box, or an array of one or two boxes split at the antimeridian.
     * A region that crosses it (Alaska and so on) uses two boxes ([[172.4, 51.2, 180, 71.4], [-180, 51.2, -129.9, 71.4]]) or one box with west > east.
     */
    bbox?: PackBBox
    /** Representative point (EPSG:4326). */
    point?: [number, number]
    /** Simplified polygon (EPSG:4326): base64 of TWKB (5 digits of precision). */
    geometry?: string
    /** Pack-specific values (a 6-digit code with a check digit, kana, county names and so on; keys are in the MASTER_NAME_RE shape). */
    extra?: Record<string, string>
}

const isDate = (s: unknown): s is string => {
    if (typeof s !== "string" || !MASTER_DATE_RE.test(s)) { return false }
    const d = new Date(`${s}T00:00:00Z`)
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}
const isLon = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= -180 && v <= 180
const isLat = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= -90 && v <= 90
/** Whether it is a box with west <= east, within +/-180, and south <= north. */
const isMasterBox = (b: unknown): boolean => Array.isArray(b) && b.length === 4 && isLon(b[0]) && isLat(b[1]) && isLon(b[2]) && isLat(b[3])
    && (b[0] as number) <= (b[2] as number) && (b[1] as number) <= (b[3] as number)
/**
 * Whether it is a bbox (PackBBox) of a master row. It reads like the core's ParseLonLatBoxes (shared/helpers/lonlat_box.ts): a single box crosses the antimeridian when west > east or east > 180
 * (the east edge, brought back within +/-180, must not pass the west edge). An array has one or two boxes; with two, the east of one is 180, the west of the other is -180, and their south and north are the same.
 */
const isMasterBBox = (v: unknown): boolean => {
    if (!Array.isArray(v) || !v.length) { return false }
    if (v.every(n => typeof n === "number")) {
        if (v.length !== 4) { return false }
        const [w, s, e, n] = v as number[]
        const east = e > 180 ? e - 360 : e
        return isLon(w) && isLat(s) && isLat(n) && s <= n && isLon(east) && ((w <= e && e <= 180) || east < w)
    }
    if (v.length > 2 || !v.every(isMasterBox)) { return false }
    if (v.length === 1) { return true }
    const boxes = v as number[][]
    const east = boxes.find(b => b[2] === 180 && b[0] > -180)
    const west = boxes.find(b => b !== east && b[0] === -180)
    return !!east && !!west && east[1] === west[1] && east[3] === west[3] && west[2] < east[0]
}
const MASTER_ROW_KEYS = ["level", "code", "parent", "name", "validFrom", "validTo", "bbox", "point", "geometry", "extra"]

/** Splits a master data file (JSON Lines; a final newline is allowed, an empty line in the middle is not) into rows. Returns the reason when invalid. */
export const ParseMasterLines = (text: string): unknown[] | string => {
    const lines = text.replace(/\r?\n$/, "").split(/\r?\n/)
    if (lines.length === 1 && lines[0] === "") { return [] }
    const rows: unknown[] = []
    for (const [i, line] of lines.entries()) {
        if (!line.trim()) { return `line ${i + 1}: empty line` }
        try { rows.push(JSON.parse(line)) } catch { return `line ${i + 1}: not JSON` }
    }
    return rows
}

/**
 * Validates master rows (before the core copies them; plugin-api/check.ts). Returns the first reason (with the 1-based line number) when invalid.
 * It checks the shape (unknown fields are not allowed), level, code shape, dates, the ranges of bbox and point, that the parent is in an upper level,
 * and that validity periods of versions with the same level and code do not overlap
 * (a zero-length version overlaps nothing; the pair of start and end dates must differ per version, because it is the primary key of region_masters). The contents of a polygon are checked when PG reads it.
 */
export const CheckMasterRows = (def: Pick<MasterDef, "levels">, rows: unknown[]): string | null => {
    const levels = def.levels.map(l => l.id)
    const codesByLevel = new Map(levels.map(l => [l, new Set<string>()]))
    const versions = new Map<string, { from: string, to: string, line: number }[]>()
    for (const [i, raw] of rows.entries()) {
        const at = `line ${i + 1}`
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) { return `${at}: not an object` }
        const r = raw as Record<string, unknown>
        const unknownKey = Object.keys(r).find(k => !MASTER_ROW_KEYS.includes(k))
        if (unknownKey !== undefined) { return `${at}: unknown key "${unknownKey}"` }
        if (typeof r.level !== "string" || !levels.includes(r.level)) { return `${at}: unknown level "${String(r.level)}"` }
        if (typeof r.code !== "string" || !MASTER_CODE_RE.test(r.code)) { return `${at}: invalid code "${String(r.code)}"` }
        const top = levels.indexOf(r.level) === 0
        if (top ? r.parent !== undefined : typeof r.parent !== "string" || !MASTER_CODE_RE.test(r.parent)) { return `${at}: ${top ? "the top level has no parent" : "invalid parent"}` }
        const name = r.name as Record<string, unknown> | undefined
        if (!name || typeof name !== "object" || Array.isArray(name) || !Object.keys(name).length || Object.values(name).some(v => typeof v !== "string" || !v)) { return `${at}: invalid name` }
        if (r.validFrom !== undefined && !isDate(r.validFrom)) { return `${at}: invalid validFrom` }
        if (r.validTo !== undefined && !isDate(r.validTo)) { return `${at}: invalid validTo` }
        const from = (r.validFrom as string | undefined) ?? ""
        const to = (r.validTo as string | undefined) ?? "￿"
        if (from > to) { return `${at}: validFrom is after validTo` }
        if (r.bbox !== undefined && !isMasterBBox(r.bbox)) { return `${at}: invalid bbox` }
        const point = r.point as unknown[] | undefined
        if (point !== undefined && !(Array.isArray(point) && point.length === 2 && isLon(point[0]) && isLat(point[1]))) { return `${at}: invalid point` }
        if (r.geometry !== undefined && !(typeof r.geometry === "string" && MASTER_GEOMETRY_RE.test(r.geometry))) { return `${at}: geometry must be base64 (TWKB)` }
        const extra = r.extra as Record<string, unknown> | undefined
        if (extra !== undefined && (!extra || typeof extra !== "object" || Array.isArray(extra) || Object.entries(extra).some(([k, v]) => !MASTER_NAME_RE.test(k) || typeof v !== "string"))) { return `${at}: invalid extra` }
        codesByLevel.get(r.level)!.add(r.code)
        const key = `${r.level}\u0000${r.code}`
        const list = versions.get(key) ?? []
        const clash = list.find(v => (v.from === from && v.to === to) || (from < to && v.from < v.to && from < v.to && v.from < to))
        if (clash) { return `${at}: overlaps line ${clash.line} (${r.level} ${r.code})` }
        versions.set(key, [...list, { from, to, line: i + 1 }])
    }
    for (const [i, raw] of rows.entries()) {
        const r = raw as MasterRow
        const above = levels.slice(0, levels.indexOf(r.level))
        if (r.parent !== undefined && !above.some(l => codesByLevel.get(l)!.has(r.parent!))) { return `line ${i + 1}: parent "${r.parent}" is not in the levels above` }
    }
    return null
}

// ------------------------------------------------------------------ Basemaps generated from masters
//
// A basemap that the core has the tile server build as PMTiles (several layers in one file) and then serves, from a region master (low zoom) and the original boundaries
// fetched by an open data scenario (high zoom). It is built in the later part of the setup and in the administrator's system settings (after the tile server is decided; not at build time).
// A pack writes only the list of layers and a style template (no SQL; the SQL of the layers is the core's fixed form, given master, level and asOf as values).
//
// Attributes of the tile features (what the style template reads):
//   code and level (the code and level of the master row), and the names: name (the name in the manifest's recommended.locale; else en_US; else any one) and
//   name_<locale> (every locale present in the master's name: name_ja_JP, name_en_US). A row without a representative point is not put in a point layer.
//   A template can simply write ["get", "name"] (the core adds, when serving, a preference for name_<locale> of the UI language).

/** Shape of the id of a basemap (the same namespace as BasemapDefinition.id; it becomes the served URL and the file name). */
export const GENERATED_BASEMAP_ID_RE = /^[a-z][a-z0-9_]{0,62}$/
/** Location of a style template (relative to the pack directory; a .json under data/basemaps/. It is not copied to the web UI: the core's api reads and serves it). */
export const GENERATED_STYLE_FILE_RE = /^data\/basemaps\/[a-z0-9][a-z0-9_-]{0,63}\.json$/
/** Name of the source in a template that points at the built PMTiles (do not write url or tiles; the core fills in the served URL). */
export const GENERATED_SOURCE = "kazamap"
/** Maximum zoom to build (above it MapLibre stretches the tiles). */
export const GENERATED_MAX_ZOOM = 14
/** Default zoom from which the original boundaries are used (below it, the master's simplified geometry). */
export const GENERATED_DETAIL_MINZOOM = 11
/** Default maxzoom of a polygon layer with no original boundaries (the master's geometry is accurate only up to about z10). */
export const GENERATED_MASTER_MAXZOOM = 10
/** Maximum number of layers in one basemap. */
export const GENERATED_LAYERS_MAX = 16
/** Maximum number of looks (variants) of one basemap. */
export const GENERATED_VARIANTS_MAX = 4
export const GENERATED_LAYER_KINDS = ["polygon", "point", "boundary"] as const
export type GeneratedLayerKind = (typeof GENERATED_LAYER_KINDS)[number]

/** One basemap built from masters (the generatedBasemaps of a RegionPack). */
export interface GeneratedBasemapDef {
    /** Basemap id (GENERATED_BASEMAP_ID_RE shape; it must not collide with the core or with basemaps and generatedBasemaps of other packs). */
    id: string
    label: LocalizedText
    /** Same as BasemapDefinition (after the build it appears in the basemap list with these values). */
    uses?: MapPurpose[]
    tone?: BasemapTone
    colors?: BasemapColors
    locales?: string[]
    /** Attribution (HTML; list the attribution of the master and of the original boundaries). */
    attribution: string
    /** Layers to put in the PMTiles (1 to GENERATED_LAYERS_MAX; ids must not repeat). */
    layers: GeneratedLayerDef[]
    /**
     * Template of the MapLibre style JSON (GENERATED_STYLE_FILE_RE shape). sources has GENERATED_SOURCE (type: vector; no url or tiles),
     * and the source-layer of every layer that reads it is an id in layers. Other sources, glyphs and sprite follow the same rules as styles in data/styles (CheckGeneratedBasemapStyle).
     */
    style: string
    /**
     * Basemaps that show the same PMTiles with another style (such as a dark version; 1 to GENERATED_VARIANTS_MAX). Building and the staleness marker are the same as the parent's,
     * and they appear in the basemap list under their own ids. The id is in the same namespace as the parent's (it must not collide with other basemaps).
     * uses, tone, colors and locales are not inherited from the parent.
     */
    variants?: GeneratedBasemapVariant[]
    /** A ready-made PMTiles of this basemap that an administrator can download instead of building it. Building stays available. */
    prebuilt?: PrebuiltBasemapDef
}

/**
 * Where the ready-made files of a generated basemap are. url points at the description (a BasemapPackage JSON, shared/types/basemap_package.ts), and the PMTiles is
 * next to it under the name written in the description. The description holds the sha256 of the PMTiles, so the one sha256 here fixes both files.
 * The files may be older than the pack's masters and layers: they are still installed, and the basemap then has the staleness marker.
 */
export interface PrebuiltBasemapDef {
    /** Description file (PREBUILT_BASEMAP_URL_RE shape: https without a port, a version-pinned URL ending in .json). */
    url: string
    /** sha256 of the description file (lowercase hex). */
    sha256: string
    /** Size of the PMTiles in bytes (shown before downloading; the description must have the same value). */
    bytes: number
}

/** URL of the description of a ready-made basemap (the same rules as FONT_URL_RE, ending in .json). */
export const PREBUILT_BASEMAP_URL_RE = /^https:\/\/(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}\/[A-Za-z0-9._~%+\/-]+\.json$/
/** Maximum size of a ready-made PMTiles (2 GiB). */
export const PREBUILT_BASEMAP_MAX_BYTES = 2 * 1024 ** 3

/** One look of a generated basemap (GeneratedBasemapDef.variants). The rules for the style template are the same as the parent's. */
export type GeneratedBasemapVariant = Pick<GeneratedBasemapDef, "id" | "label" | "uses" | "tone" | "colors" | "locales" | "style">

/** The entries that appear in the basemap list (the parent and its variants; the parent is first). */
export const GeneratedBasemapViews = (def: GeneratedBasemapDef): GeneratedBasemapVariant[] => {
    const { id, label, uses, tone, colors, locales, style } = def
    return [{ id, label, uses, tone, colors, locales, style }, ...def.variants ?? []]
}

/** One layer of a generated basemap (one MVT layer). */
export interface GeneratedLayerDef {
    /** Name of the MVT layer (the style's source-layer; MASTER_NAME_RE shape). */
    id: string
    /** Which master and which level (the level may be an array). */
    master: string
    level: string | string[]
    /**
     * Geometry (polygon), representative point, or boundary line. Text goes on the point layer. boundary merges the outlines of the same rows as the polygon into one line per tile
     * (a shared edge between neighbors is drawn once, so dashes work; drawing a polygon outline with a line layer would draw shared edges twice and fill the gaps between dashes). Its only attribute is level.
     */
    kind: GeneratedLayerKind
    /** Zoom range in which this layer is shown (integers from 0 to GENERATED_MAX_ZOOM). Defaults come from GeneratedLayerZooms. */
    minzoom?: number
    maxzoom?: number
    /**
     * Build high zooms from the original boundaries (polygon and boundary layers only). scenario is the id of an open data scenario that provides boundary
     * reference data (use: boundary); the code and geometry columns are read from the roles of that reference data. The core fetches it, merges it into one shape per level code,
     * and keeps it in the system schema: if the original boundaries have the level's code, that shape; otherwise the merged shapes of the codes that are descendants of that row in the master
     * (state = counties, designated city = wards). From minzoom (default GENERATED_DETAIL_MINZOOM) up the original boundaries are used, and below it the master's shape.
     */
    detail?: { scenario: string, minzoom?: number }
    /** Point in time (YYYY-MM-DD; chosen by the validity periods of master rows; the version valid on the master's today when absent). */
    asOf?: string
}

/** Zooms of a layer (omissions filled in). detailMinzoom is the zoom from which the original boundaries are used (null when they are not used). */
export const GeneratedLayerZooms = (layer: Pick<GeneratedLayerDef, "kind" | "minzoom" | "maxzoom" | "detail">): { minzoom: number, maxzoom: number, detailMinzoom: number | null } => ({
    minzoom: layer.minzoom ?? 0,
    maxzoom: layer.maxzoom ?? (layer.kind === "point" || layer.detail ? GENERATED_MAX_ZOOM : GENERATED_MASTER_MAXZOOM),
    detailMinzoom: layer.detail ? layer.detail.minzoom ?? GENERATED_DETAIL_MINZOOM : null,
})

/** Checks the combination of zooms of a layer (0 to GENERATED_MAX_ZOOM, minzoom <= maxzoom, the original boundaries' minzoom between them, and no original boundaries on a point layer). Returns the reason when invalid. */
export const CheckGeneratedLayerZooms = (layer: Pick<GeneratedLayerDef, "kind" | "minzoom" | "maxzoom" | "detail">): string | null => {
    if (layer.kind === "point" && layer.detail) { return "a point layer cannot have detail" }
    const z = GeneratedLayerZooms(layer)
    const ok = (n: number) => Number.isInteger(n) && n >= 0 && n <= GENERATED_MAX_ZOOM
    if (![z.minzoom, z.maxzoom, ...z.detailMinzoom === null ? [] : [z.detailMinzoom]].every(ok)) { return `zooms must be integers from 0 to ${GENERATED_MAX_ZOOM}` }
    if (z.minzoom > z.maxzoom) { return "minzoom is greater than maxzoom" }
    if (z.detailMinzoom !== null && (z.detailMinzoom < z.minzoom || z.detailMinzoom > z.maxzoom)) { return "detail.minzoom must be between minzoom and maxzoom" }
    return null
}

/**
 * Validates a style template (raw is the JSON.parse result, bytes the file size, styleFiles the names in the same pack's data/styles).
 * On top of the same rules as styles in data/styles (CheckBasemapStyleFile), GENERATED_SOURCE must be type: vector with no url or tiles, and
 * at least one layer must read it, with a source-layer that is one of the ids in layers. Used in two places: check.ts and the core (before serving).
 * SECURITY (basemap styles): it builds on CheckBasemapStyleFile, so keep that check first and unchanged.
 */
export const CheckGeneratedBasemapStyle = (packId: string, def: Pick<GeneratedBasemapDef, "style" | "layers">, bytes: number, raw: unknown, styleFiles: readonly string[]): { error: string | null, urls: string[] } => {
    const r = CheckBasemapStyleFile(packId, def.style.slice(def.style.lastIndexOf("/") + 1), bytes, raw, styleFiles)
    if (r.error) { return r }
    const fail = (error: string) => ({ error, urls: r.urls })
    const style = raw as { sources: Record<string, Record<string, unknown>>, layers: unknown[] }
    const source = style.sources[GENERATED_SOURCE]
    if (!source || source.type !== "vector") { return fail(`sources.${GENERATED_SOURCE}: must be a vector source`) }
    if ("url" in source || "tiles" in source) { return fail(`sources.${GENERATED_SOURCE}: do not write url or tiles (kazamap sets them)`) }
    const ids = def.layers.map(l => l.id)
    let used = false
    for (const [i, l] of style.layers.entries()) {
        const layer = l as Record<string, unknown> | null
        if (!layer || typeof layer !== "object" || layer.source !== GENERATED_SOURCE) { continue }
        if (typeof layer["source-layer"] !== "string" || !ids.includes(layer["source-layer"])) { return fail(`layers.${i}: source-layer must be one of ${ids.join(", ")}`) }
        used = true
    }
    if (!used) { return fail(`layers: no layer reads the source ${GENERATED_SOURCE}`) }
    return { error: null, urls: r.urls }
}

// ------------------------------------------------------------------ Pack

/** What a pack passes as the default export of its shared/index.ts. */
export interface RegionPack {
    basemaps?: BasemapDefinition[]
    fonts?: FontDefinition[]
    srid?: SridProvider
    normalizers?: NormalizerDef[]
    codeKeys?: CodeKeyDef[]
    grids?: GridDef[]
    words?: RegionWords
    /**
     * Character encodings to choose from when a file cannot be read as UTF-8 (the first is the default; for previews of a Shapefile with no .cpg and of CSV).
     * They are also added to the preview's encoding choices.
     */
    encodings?: string[]
    /**
     * Table of eras (date format letters g, gg, ggg and e). Need not be in order of start date.
     * When several packs have a table, only the table of the pack that comes first by rank is used (mixing tables would make ranges disagree).
     */
    eras?: PackEra[]
    /**
     * Candidate date formats (matched against samples in the import screen's popup).
     * The core has only year-first Gregorian formats (yyyy-MM-dd, yyyy/M/d and so on), so formats whose month-day order differs by country, and era-based formats, come from the pack.
     */
    dateFormats?: string[]
    /** Reading-based search (ja_jp: kana; only the pack that comes first by rank is used). */
    reading?: SearchReadingDef
    /** How coordinates are read (ja_jp: north latitude, east longitude, degrees-minutes-seconds; tried in pack order, and the core's reader is used if none can read it). */
    parseCoordinate?: CoordinateParser
    /** Fonts for UI text (ja_jp: M PLUS Rounded 1c). */
    uiFonts?: UiFontDef[]
    /** Format readers (jp.fgd, jp.fgd_dem). */
    readers?: ReaderDef[]
    /** Open data distributors and scenarios (manifests; column presets are the columnPreset inside them). */
    scenarioGroups?: ScenarioGroupDef[]
    scenarios?: ScenarioDef[]
    /** Kinds of reference data. */
    references?: ReferenceKindDef[]
    /** Geocoders. */
    geocoders?: GeocoderDef[]
    /** Region masters (data files are under the pack's data/). */
    masters?: MasterDef[]
    /** Basemaps built from masters (style templates are under the pack's data/basemaps/). */
    generatedBasemaps?: GeneratedBasemapDef[]
    /**
     * Translations of texts (locale -> texts; they override the core's English). These are texts that appear outside the screens, not the UI texts (the web UI's locales):
     * comments in the code examples of the style export, display names of definitions and country names, and emails, notifications and names the api builds.
     */
    texts?: Record<string, PackTexts>
}

/** Translated texts a pack holds (for one locale). */
export interface PackTexts {
    /** Comments in the code examples of the style export (keys and {...} placeholders are the same as CODE_TEXTS in shared/style/export/code.ts; do not use different ones). */
    styleExportCode?: Record<string, string>
    /**
     * Translations of definitions (the LocalizedText of the core and of each pack). Kind (DEF_TEXT_KINDS) -> definition id -> the same shape as the definition, with strings only in the fields to translate.
     * An array becomes an object keyed by id if its elements have an id (scopes and so on), keyed by value if they have a value (the values of a scope), and otherwise an array in the same order
     * (notices, guide.steps and so on). Registration (shared/plugin/registry.ts) lays them over the definitions' LocalizedText at load time (if the definition has a value for the locale, that wins).
     * Do not use fields or ids that the definition does not have.
     */
    defs?: PackDefTexts
    /** Names of countries or regions (ISO 3166-1 alpha-3 -> name; the values of the "country or region" scope of the world-wide layer). */
    countries?: Record<string, string>
    /** Names of regions that are not countries (region names of the building footprint tiles (Microsoft RegionName; continents, disputed areas and so on) -> name). */
    regions?: Record<string, string>
    /** Emails the api sends (keys and {...} placeholders are the same as MAIL_TEXTS in api/src/manager/mail_texts.ts). */
    mail?: Record<string, string>
    /** Notifications (failure or stop of a scheduled import and so on; keys and {...} are the same as NOTIFY_TEXTS in api/src/manager/mail_texts.ts). */
    notify?: Record<string, string>
    /** Names and headings the api builds ("Copy of {name}", the lon/lat column names of an export and so on; keys and {...} are the same as NAME_TEXTS in api/src/manager/mail_texts.ts). */
    names?: Record<string, string>
    /**
     * Date formats of an exported xlsx (Excel formatCode; keys are XLSX_DATE_TEXTS in api/src/manager/data_export/zip.ts: date, datetime, datetime_ms.
     * The core's is yyyy-mm-dd. Quotes, angle brackets and & cannot be used).
     */
    xlsxDates?: Record<string, string>
}

/** A tree of translations (the same shape as the definition; the leaves are translated strings). */
export type DefTextTree = string | DefTextTree[] | { [key: string]: DefTextTree }

/**
 * Kinds of definitions to lay translations over (the keys of PackTexts.defs). packs is the pack manifest (name); basemaps and fonts are the built-in ones of the core and the packs;
 * srids is keyed by SRID number (the core's 4326 and 3857, and the pack's srid.srids); datums and datumGroups are the pack's srid datums;
 * datumFamilies is the core's group of datums (wgs84). The others are the fields of RegionPack with the same names.
 */
export const DEF_TEXT_KINDS = [
    "packs", "basemaps", "fonts", "srids", "datums", "datumGroups", "datumFamilies", "normalizers", "codeKeys", "grids",
    "scenarioGroups", "scenarios", "references", "geocoders", "masters", "generatedBasemaps",
] as const
export type DefTextKind = typeof DEF_TEXT_KINDS[number]
export type PackDefTexts = Partial<Record<DefTextKind, Record<string, DefTextTree>>>

/** One pack's entry that plugins.gen.ts lists (the manifest is embedded as JSON at generation time). */
export interface PluginModule {
    manifest: unknown
    pack: unknown
    /** When loaded from inside a bundle pack, the id of that bundle pack (the outermost one). */
    bundle?: string
    /** Display name of that bundle pack (shown on the settings screen; gen.mjs fills it in). */
    bundleName?: LocalizedText
    /** Rank overridden by the bundle pack's packs (it takes precedence over manifest.rank). */
    rank?: number
    /** Pack directory (relative to the plugins location, or absolute; the api reads master data files from it; gen.mjs fills it in). */
    dir?: string
    /**
     * Whether it was loaded from a copy that went through the runtime guard (rewriting of a[k]; plugin-api/guard_keys.mjs), marked in the copy's shared/index.ts
     * (gen.mjs fills it in). The build's PLUGIN_MODULES warns about entries where this is not true (loading is not stopped).
     */
    guarded?: boolean
    /** Result of verifying the official review signature (gen.mjs fills it in; absent in an old plugins.gen.ts). */
    review?: PackReview
}

/**
 * Why a signature is missing or unusable (VerifyPackSignature in plugin-api/signature.mjs). none: no signature file. malformed: wrong shape.
 * unknown_key: a key that is not trusted. bad_signature: the signature does not match. id_mismatch: a signature for another pack (id or location).
 * version_mismatch: a signature for another version. content_mismatch: the contents changed after signing. content_unreadable: the content hash cannot be computed.
 * expired: past its expiry. revoked: revoked. below_minimum: older than the minimum version the core accepts.
 */
export const PACK_UNSIGNED_REASONS = [
    "none", "malformed", "unknown_key", "bad_signature", "id_mismatch", "version_mismatch", "content_mismatch", "content_unreadable", "expired", "revoked", "below_minimum",
] as const
export type PackUnsignedReason = typeof PACK_UNSIGNED_REASONS[number]

/**
 * Result of the official review. signed: a version that the official review approved (the signature is valid). unsigned: a version that was not reviewed;
 * allowed is why it was taken in anyway (named: an administrator named it in KAZAMAP_PLUGINS_UNSIGNED; no_keys: this build has no official key yet).
 */
export type PackReview =
    | { status: "signed", kid: string, reviewedAt: string, expires: string, contentHash: string }
    | { status: "unsigned", reason: PackUnsignedReason, detail?: string, allowed: "named" | "no_keys" }

/** A pack that was loaded. */
export interface LoadedPack {
    manifest: PluginManifest
    pack: RegionPack
    /** When loaded from inside a bundle pack, the id of that bundle pack (where the chip on the screen comes from). */
    bundle?: string
    /** Display name of that bundle pack (bundleName of PluginModule). */
    bundleName?: LocalizedText
    /** Pack directory (dir of PluginModule). */
    dir?: string
    /** Result of the official review (review of PluginModule). */
    review?: PackReview
}

/** Used by GET /system/plugins, by the check for mismatch with the web UI, and by the pack list on the settings screen. */
export interface PluginInfo {
    id: string
    version: string
    /** Kind of pack (manifest.kind; region when omitted). */
    kind?: string
    /** Display name (manifest.name). */
    name?: LocalizedText
    /** When loaded from inside a bundle pack, the id of that bundle pack. */
    bundle?: string
    /** Display name of that bundle pack (a bundle pack is not in packs, so it is passed here). */
    bundleName?: LocalizedText
    /** Result of the official review. Absent in an old build (from before gen.mjs filled it in). */
    review?: PackReview
}

export interface PluginFailure {
    id: string
    error: string
}

// Shape of the UI texts (the type of the translations in a pack's webui/locales/<locale>/).
export type { DeepPartial, UiTexts } from "./ui_texts"
