import { existsSync } from "node:fs"
import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import { GetSqlMode, Rows } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { FetchJson, FetchPolicyOf } from "kazamap-shared/helpers/safe_fetch"
import { BASEMAP_STYLES_PATH, CheckBasemapStyleFile } from "kazamap-shared/plugin/types"
import { Packs } from "kazamap-shared/plugin/registry"
import { NormalizeLayer, StyleError, type StyleSpecification } from "kazamap-shared/style"
import {
    type ArrangeItem, type ExportBasemap, type ExportIssue, type ExportOptions, type ExportResult, type ExportTarget, type ExportableLayer,
    BuildMaplibreStyle, EXPORT_META_KEY, ResolveUrl, ToExportLayer, ToKazamapJson5,
} from "kazamap-shared/style/export"
import { TableAttributionOf } from "kazamap-shared/types/import"
import { type MapSettings, type ResolvedBasemap, BasemapUsable, DefaultFontFor, ServedFonts } from "kazamap-shared/types/map"
import type { MapLayerItem, MapViewState } from "kazamap-shared/types/maps"
import type { AppConfig } from "kazamap-shared/types/setup"
import { ResolveMapSettings } from "@src/service/system"
import { type ResponseData, ResponseApiError } from "./api_gateway"
import { GeneratedBasemapDefinitions, GeneratedBasemapStyle } from "./generated_basemaps"
import { GetImportConfig } from "./ingest/store"
import { SystemLocale } from "./mail_texts"
import { AppOrigin } from "./public_url"
import { PackDataDirs } from "./region_masters"

// Saved layers and maps as a style document that map libraries read from a URL:
// - style.json: a MapLibre style, the same as the MapLibre output of the web UI's style export
// - style.json5: the same style with layers in kazamap format and comments (ToKazamapJson5)
// What the export would warn about goes into metadata (and, in style.json5, comments too).
// A map comes with its basemap, a layer without one. URLs are absolute, built from public_url.
//
// SECURITY (authorization): nothing is authorized here. The callers pass only layers the reader may have: service/layers.ts and maps.ts
// (signed in), service/public.ts (public links, guest = true).
// SECURITY (SSRF, outbound HTTP): a style-type basemap is fetched by the server, also for readers without sign-in. The URL comes only from the
// basemap list (app.yaml, set by an administrator), never from the request. When changing: keep FetchJson of safe_fetch.ts as the only way out,
// with the size and time limits and the cache (so that repeated reads do not become repeated requests to the outside).

export const STYLE_JSON_FILES = ["style.json", "style.json5"] as const
export type StyleJsonFile = typeof STYLE_JSON_FILES[number]
export const IsStyleJsonFile = (v: unknown): v is StyleJsonFile => (STYLE_JSON_FILES as readonly unknown[]).includes(v)

// Values of the web UI's light theme (webui/src/manager/theme.ts), so that the output equals the export on screen (checked by the golden test)
/** Color of layers with neither a style nor a color (primary.main) */
const FALLBACK_COLOR = "#1d58d8"
/** Background under a raster basemap, or alone when the basemap cannot be read (background.default) */
const BACKGROUND = "#f3f3f8"

const BASEMAP_MAX_BYTES = 4 * 1024 * 1024
const BASEMAP_TIMEOUT_MS = 10_000
/** How long a fetched basemap style is reused, and how long a failure is remembered */
const BASEMAP_TTL_MS = 10 * 60_000
const BASEMAP_FAILURE_TTL_MS = 60_000

type BasemapStyle = StyleSpecification | null
/** By URL. Holds only the basemaps in the settings, so it does not grow with requests */
const basemapCache = new Map<string, { until: number, style: Promise<BasemapStyle> }>()

/** Forgets fetched basemap styles (golden tests) */
export const ClearBasemapStyleCache = (): void => basemapCache.clear()

/** A region pack's own style (/basemaps/<pack>/<file>), read from the pack: the web UI's address may not be reachable from here. Checked as in the web UI build */
const packStyle = async (url: string): Promise<BasemapStyle> => {
    const [packId, name, ...rest] = url.slice(BASEMAP_STYLES_PATH.length).split("/")
    const pack = Packs().find(p => p.manifest.id === packId)
    if (!pack?.dir || !name?.endsWith(".json") || rest.length) { return null }
    const dir = PackDataDirs(pack.dir).map(d => path.join(d, "data/styles")).find(existsSync)
    // Only names that are in the directory are read, so the name cannot leave it
    const files = dir ? await readdir(dir) : []
    if (!dir || !files.includes(name)) { return null }
    const buf = await readFile(path.join(dir, name))
    const raw = JSON.parse(buf.toString("utf8")) as unknown
    const { error } = CheckBasemapStyleFile(packId, name, buf.length, raw, files)
    if (error) { throw new Error(error) }
    return raw as StyleSpecification
}

const fetchStyle = async (url: string): Promise<BasemapStyle> => {
    // import.url's host lists are about imports; the basemap's host is chosen by the administrator. Private addresses are opened by the same setting
    const policy = FetchPolicyOf({ allow_hosts: [], deny_hosts: [], allow_private_cidrs: GetImportConfig().url.allow_private_cidrs, allow_http: true })
    const { json } = await FetchJson<StyleSpecification>(url, { policy, signal: AbortSignal.timeout(BASEMAP_TIMEOUT_MS), maxBytes: BASEMAP_MAX_BYTES })
    return Array.isArray(json?.layers) && json.sources && typeof json.sources === "object" ? json : null
}

/** The JSON of a style-type basemap. null if it cannot be read (the export then has only the background, with a warning) */
const basemapStyleOf = async (basemap: ResolvedBasemap, origin: string): Promise<BasemapStyle> => {
    if (basemap.type !== "style" || !basemap.url) { return null }
    // The host is enough for the log: the path and query may hold a key
    const failed = (e: unknown): null => {
        console.warn("[STYLE_JSON]", "could not read the basemap style", basemap.id, (e as Error)?.message)
        return null
    }
    if (basemap.generated) { return GeneratedBasemapStyle(basemap.id, SystemLocale()).then(s => s as BasemapStyle, failed) }
    if (basemap.url.startsWith(BASEMAP_STYLES_PATH)) { return packStyle(basemap.url).catch(failed) }
    const url = ResolveUrl(basemap.url, origin)
    const cached = basemapCache.get(url)
    if (cached && cached.until > Date.now()) { return cached.style }
    const entry = { until: Date.now() + BASEMAP_TTL_MS, style: fetchStyle(url).catch(failed) }
    basemapCache.set(url, entry)
    const style = await entry.style
    if (!style) { entry.until = Date.now() + BASEMAP_FAILURE_TTL_MS }
    return style
}

/** The map's basemap, else the default of the view (light: a style document has no theme) */
const basemapOf = async (settings: MapSettings, id: string | null, origin: string): Promise<ExportBasemap | null> => {
    const find = (v: string | null) => v ? settings.basemaps.find(b => b.id === v) : undefined
    const definition = find(id) ?? find(settings.purpose_defaults.view.light) ?? settings.basemaps.find(b => BasemapUsable(b, "view"))
    return definition ? { definition, style: await basemapStyleOf(definition, origin), background: BACKGROUND } : null
}

/** Attribution of the layers' tables, by layer uid. Only the text (also written to the tile server's tiles.json); the table is not named */
const attributionsOf = async (uids: string[]): Promise<Map<string, string>> => {
    const rows = uids.length
        ? await Rows<{ uid: string, properties: Record<string, unknown> | null }>(
            "SELECT l.uid, t.properties FROM $T{map_layers_live} l JOIN $T{tables_info_live} t ON t.uid = l.table_uid WHERE l.uid = ANY($1::text[])", [uids]) ?? []
        : []
    return new Map(rows.flatMap(r => { const text = TableAttributionOf(r.properties); return text ? [[r.uid.trim(), text] as const] : [] }))
}

/** A layer the reader may have. drawable: false if its table is gone or not visible (IsLayerDrawable; public links do not know, so true) */
export interface StyleJsonLayer {
    layer: ExportableLayer
    drawable: boolean
}

export type StyleJsonSource =
    | { kind: "layer", layer: StyleJsonLayer }
    /** uid is null for a public link (the link must not tell it). items may name layers that are not in layers (left out with a warning) */
    | { kind: "map", uid: string | null, name: string, items: readonly MapLayerItem[], layers: readonly StyleJsonLayer[], basemap: string | null, view: MapViewState | null }

const itemOf = (i: MapLayerItem): ArrangeItem => ({ uid: i.layer_uid, visible: i.visible, opacity: i.opacity, ...(i.style ? { style: i.style } : {}) })

/**
 * BuildMaplibreStyle, with a basemap style that breaks it treated like one that cannot be read (only the background, with a warning).
 * The basemap's JSON comes from outside and only its outline was checked; a public link must not stop opening because of it
 */
const buildStyle = (target: ExportTarget, options: ExportOptions): ExportResult<StyleSpecification> => {
    try {
        return BuildMaplibreStyle(target, options)
    } catch (e) {
        const { basemap } = options
        if (!basemap?.style) { throw e }
        // Without the basemap's style. If that fails too, the cause is not the basemap and the error goes up
        const result = BuildMaplibreStyle(target, { ...options, basemap: { ...basemap, style: null } })
        console.warn("[STYLE_JSON]", "the basemap style is broken", basemap.definition.id, (e as Error)?.message)
        return result
    }
}

/** For style.json5: leaves out the layers that kazamap format does not have (such as a basemap's "sky"), with a warning each */
const withoutUnsupported = ({ output, issues }: ExportResult<StyleSpecification>): ExportResult<StyleSpecification> => {
    const left: ExportIssue[] = []
    const layers = output.layers.filter((layer, i) => {
        try {
            NormalizeLayer(layer, i)
            return true
        } catch (e) {
            if (!(e instanceof StyleError)) { throw e }
            left.push({
                level: "warning", code: "layer_invalid", layer_id: layer.id, params: { name: layer.id },
                message: `layer "${layer.id}" cannot be written in kazamap format and was left out: ${e.message}`,
            })
            return false
        }
    })
    return left.length ? { output: { ...output, layers }, issues: [...issues, ...left] } : { output, issues }
}

/** What style.json's metadata says about the export (instead of the export's time, which would change on every read) */
const metadataOf = (source: StyleJsonSource, issues: readonly ExportIssue[]) => ({
    kind: source.kind,
    version: process.env.KAZAMAP_BUILD_ID || null,
    ...(source.kind === "map" ? { map: { ...(source.uid ? { uid: source.uid } : {}), name: source.name } } : {}),
    ...(issues.length ? { issues } : {}),
})

/**
 * The response of style.json / style.json5. 409 public_url_required if kazamap does not know its own address (tile and font URLs could not be absolute).
 * guest: read without sign-in; blank basemaps that need sign-in (map.basemap_style_guest: false in strict mode) are left out.
 */
export const StyleJsonResponse = async (file: StyleJsonFile, source: StyleJsonSource, { guest = false }: { guest?: boolean } = {}): Promise<ResponseData> => {
    const origin = AppOrigin()
    if (!origin) { return { ...ResponseApiError({ position: "STYLE_JSON", reason: "public_url_required" }), statusCode: 409 } }
    const config = GetConfig<AppConfig>("app") || null
    const hideGenerated = guest && GetSqlMode() === "strict" && config?.map?.basemap_style_guest === false
    const settings = ResolveMapSettings(config, hideGenerated ? [] : await GeneratedBasemapDefinitions())

    const sources = source.kind === "layer" ? [source.layer] : source.layers
    const attributions = await attributionsOf(sources.map(s => s.layer.uid))
    const layers = sources.map(({ layer, drawable }) => ToExportLayer(layer, { fallbackColor: FALLBACK_COLOR, drawable, attribution: attributions.get(layer.uid) }))
    const target: ExportTarget = source.kind === "layer"
        ? { kind: "layer", layer: layers[0] }
        : { kind: "map", uid: source.uid ?? "", name: source.name, items: source.items.map(itemOf), layers, view: source.view }

    const json5 = file === "style.json5"
    const built = buildStyle(target, {
        origin,
        glyphs: settings.glyphs,
        fonts: { served: ServedFonts(settings), fallback: DefaultFontFor(settings, SystemLocale()) },
        basemap: source.kind === "map" ? await basemapOf(settings, source.basemap, origin) : null,
        platform: "web",
        overview: true,
        meta: { version: null, exported_at: "" },
    })
    const { output, issues } = json5 ? withoutUnsupported(built) : built
    const style: StyleSpecification = { ...output, metadata: { [EXPORT_META_KEY]: metadataOf(source, issues) } }
    return {
        statusCode: 200,
        // no-store: what may be read changes when sharing is stopped or the layer is saved
        headers: { "Content-Type": json5 ? "application/json5; charset=utf-8" : "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
        body: json5
            ? ToKazamapJson5(style, { issues, header: ["MapLibre style with layers in kazamap format. Map libraries read style.json, next to this file"] })
            : JSON.stringify(style),
    }
}
