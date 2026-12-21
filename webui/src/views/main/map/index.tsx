import { useLocale, useLocaleKey, useMainLocale } from "@_src/locales/helper"
import { InitialMapView, useMainRegion } from "@_src/manager/main_region"
import type { StyleSet } from "@_src/types"
import * as Icon from "@_resources/icons"
import { Alert, Badge, Box, Button, CircularProgress, IconButton, LinearProgress, Link, Menu, MenuItem, Popover, Stack, Tooltip, Typography, useTheme } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import { ResolveTextFont } from "kazamap-shared/style"
import { BasemapStyleOf } from "kazamap-shared/style/export"
import { type BasemapDefinition, BasemapUsable, DefaultFontFor, type MapPurpose, type MapSettings, type MapView as MapViewSetting, type ResolvedBasemap, ServedFonts } from "kazamap-shared/types/map"
import type { MapViewState } from "kazamap-shared/types/maps"
import { PreserveDrawLayers } from "@kazamap/draw"
import * as maplibregl from "maplibre-gl"
import { type GeoJSONSource, type LayerSpecification, type MapLayerMouseEvent, type RequestTransformFunction, type StyleSpecification } from "maplibre-gl"
import "maplibre-gl/dist/maplibre-gl.css"
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { CopyText } from "../api_keys"
import { BasemapOption, IsStaleBasemap, StaleBasemapText } from "./basemap_mark"
import { MapMinimap } from "./minimap"
import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { BasemapStyleQuery, BasemapStyleUrl, FitMapTo, type UserLayer, absoluteTileUrl, useMapSettings, userLayerId, userSourceId } from "./utils"
import {
    type FailedTarget, FailedTiles, ForgetFailedBelow, LOADING_LAYER_ID, LOADING_SOURCE_ID, type LoadingColors, LoadingFeatures, LoadingPattern, LoadingPatternOf,
    type LoadingSource, type LoadingSummary, PendingTiles, SubscribePendingTiles, TileUrlMatcher, isKazamapTileUrl, loadingStyle,
} from "../tile_loading"
import { LabelSeparator } from "@_locales/punct"

// The map itself (MapView): the basemap and the userLayers (overlaid data) are kept separate.
// - They are assembled into one style JSON and passed to map.setStyle(style, { diff: true }). Swapping the basemap leaves the userLayers as they are,
//   and MapLibre applies only the difference (the view and events are kept).
// - userLayers are stacked on top of the basemap.
// - The basemap list and the default come from GET /system/map (map in app.yaml). Per screen purpose (purpose: view, import, edit), the list is narrowed to
//   the basemaps usable for that purpose (uses), and the default is chosen by purpose and theme (light / dark) (purpose_defaults; see ResolveMapSettings in the api).
//   The user's choice is remembered per purpose in localStorage (a per-viewer preference, so if it is no longer usable the default simply applies). A screen that opens
//   a map (maps) holds the choice from outside through basemap / onBasemapChange (remembered per map; it is shown even if it is not in that purpose's list,
//   because the map's author chose it; if it exists nowhere the default applies in the same way).
// - Label fonts come from kazamap's glyphs (GET /system/map; static files of the web UI). A style can have only one glyphs, so the style's glyphs are kazamap's,
//   and only requests for fontstacks that kazamap does not serve (label fonts of a style basemap) are redirected by transformRequest to the basemap style's glyphs (glyphRouter).
//   Japanese text is drawn from pbf too (localIdeographFontFamily: false, because browser fonts change glyph shapes and weights per OS).
//   The text-font of userLayer symbols is aligned to the served fonts (anything missing or not served uses the default font; ResolveTextFont).
// - While kazamap tiles (kzt://) are loading, a hatched placeholder is drawn over the tile's extent (the topmost layer; tile_loading.ts).
//   The placeholder's data is replaced with setData, and transformStyle carries over the previous data so setStyle(diff) does not reset it to empty.
//   Tiles that take long get dark hatching, failed tiles get crossed hatching (clicking re-fetches only that tile with map.refreshTiles),
//   and heavy or failed tiles are also shown in the notice at the bottom edge (same place as notices).
//   Loading progress is a thin bar at the top of the map: from the start of loading until everything has arrived counts as one round, and the value is tiles arrived / tiles requested in that time
//   (it can go back when requests increase midway, since the denominator grows; failures and aborts count as finished; to avoid flicker when tiles come at once from cache,
//   it is shown only when loading takes longer than PROGRESS_DELAY_MS).

// Imported rasters (COGs in EPSG:3857 served by the tile server) are read as cog://<URL> (maplibre-cog-protocol).
// It is loaded when the first cog:// tile is read, so geotiff.js is not in the initial bundle.
maplibregl.addProtocol("cog", async params => {
    const { cogProtocol } = await import("@geomatico/maplibre-cog-protocol")
    return cogProtocol(params)
})

// pmtiles://<URL> of a style basemap (e.g. optimized vector tiles of the GSI) is read the same way, loaded when used like cog.
let pmtiles: Promise<import("pmtiles").Protocol> | null = null
maplibregl.addProtocol("pmtiles", async (params, abortController) => {
    pmtiles ??= import("pmtiles").then(m => new m.Protocol())
    return (await pmtiles).tile(params, abortController)
})

/**
 * Redirects requests for glyphs of fontstacks that kazamap does not serve to the glyphs of the basemap's style.
 * The text-font of userLayers is aligned to the served fonts (ResolveTextFont), so only basemap labels ask for fontstacks that are not served.
 * MapLibre puts the fontstack into the template as is (without encoding), so it is cut out before and after kazamap's template.
 * Returns null when no redirect is needed (kazamap has no glyphs, so the basemap's glyphs are used as they are, or the basemap has no glyphs).
 */
const glyphRouter = (kazamap: string | null, served: readonly string[], basemap: string | null | undefined): RequestTransformFunction | null => {
    const at = kazamap?.indexOf("{fontstack}") ?? -1
    const rangeAt = kazamap?.indexOf("{range}", at) ?? -1
    if (!kazamap || !basemap || at < 0 || rangeAt < 0) { return null }
    const prefix = kazamap.slice(0, at)
    const middle = kazamap.slice(at + "{fontstack}".length, rangeAt)
    const suffix = kazamap.slice(rangeAt + "{range}".length)
    return (url, resourceType) => {
        if (resourceType !== "Glyphs" || !url.startsWith(prefix) || !url.endsWith(suffix)) { return undefined }
        const inner = url.slice(prefix.length, url.length - suffix.length)
        const split = inner.lastIndexOf(middle)
        const fontstack = inner.slice(0, split)
        // A text-font that lists several fonts (["A", "B"]) is requested as one "A,B". If all are served, kazamap's is kept
        if (split < 0 || fontstack.split(",").every(f => served.includes(f))) { return undefined }
        return { url: basemap.replace("{fontstack}", fontstack).replace("{range}", inner.slice(split + middle.length)) }
    }
}

/**
 * Prefix of the layers and sources of shape editing on the map (@kazamap/react-maplibre-draw). They would be removed by setStyle(diff) if the style lacks them,
 * so transformStyle carries them over from the previous style (draw would add them again on styledata, but this avoids flicker).
 */
export const EDIT_DRAW_PREFIX = "kz-edit"
const preserveEditLayers = PreserveDrawLayers(EDIT_DRAW_PREFIX)

/** transformStyle for setStyle: carries over the shape editing layers, and uses the previous style's data for the loading placeholder */
const transformStyle = (previous: StyleSpecification | undefined, next: StyleSpecification): StyleSpecification => {
    const out = preserveEditLayers(previous, next)
    const loading = previous?.sources[LOADING_SOURCE_ID]
    return loading && out.sources[LOADING_SOURCE_ID] ? { ...out, sources: { ...out.sources, [LOADING_SOURCE_ID]: loading } } : out
}

const BASEMAP_KEY = (purpose: MapPurpose) => `kazamap:basemap:${purpose}`
/** The choice made before purposes were split (one for all screens). Read once as the initial value of view */
const LEGACY_BASEMAP_KEY = "kazamap:basemap"
const readStorage = (key: string): string | null => {
    try {
        return localStorage.getItem(key)
    } catch {
        return null
    }
}

/** Basemaps remembered per purpose. When view has none yet, the earlier choice is moved over (the old key is removed, so it is read only once) */
const readBasemap = (purpose: MapPurpose): string | null => {
    const stored = readStorage(BASEMAP_KEY(purpose))
    if (stored !== null || purpose !== "view") { return stored }
    const legacy = readStorage(LEGACY_BASEMAP_KEY)
    if (legacy === null) { return null }
    writeStorage(BASEMAP_KEY(purpose), legacy)
    try {
        localStorage.removeItem(LEGACY_BASEMAP_KEY)
    } catch (e) {
        console.warn("MAP_VIEW_STORAGE", e)
    }
    return legacy
}

const writeStorage = (key: string, value: string) => {
    try {
        localStorage.setItem(key, value)
    } catch (e) {
        console.warn("MAP_VIEW_STORAGE", e)
    }
}

const styles = {
    root: {
        position: "relative",
        width: "100%",
        height: "100%",
        minHeight: 0,
        overflow: "hidden",
    },
    canvas: {
        position: "absolute",
        inset: 0,
    },
    // Tilt (below the navigation; the top of the map is left for each screen's toolbar)
    tilt: {
        position: "absolute",
        top: "112px",
        insetInlineEnd: "10px",
        zIndex: 2,
    },
    // Basemap switch (below tilt)
    basemap: {
        position: "absolute",
        top: "152px",
        insetInlineEnd: "10px",
        zIndex: 2,
    },
    // Sources (bottom right corner; the basemap's and the data's attribution together, instead of MapLibre's info icon). Shown on click so it does not fill the screen
    sources: {
        position: "absolute",
        bottom: "10px",
        insetInlineEnd: "10px",
        zIndex: 3,
    },
    // Right edge of the bottom notice when the sources icon is present (leaves the icon's width so the notice's buttons do not go under the icon)
    noticeBesideSources: {
        insetInlineEnd: "48px",
    },
    sourcesBody: {
        padding: "0.75rem 1rem",
        maxWidth: "28rem",
    },
    // Tile loading progress (at the very top of the map)
    progress: {
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        zIndex: 3,
    },
    // Notice at the bottom edge (tile loading, plus the screen's notices stacked; above the scale).
    // It is a full-width box, so empty parts let map operations through (narrow notices, such as the SQL geometry column picker of preview.tsx)
    notice: {
        position: "absolute",
        insetInlineStart: "8px",
        insetInlineEnd: "8px",
        bottom: "32px",
        zIndex: 2,
        display: "flex",
        flexDirection: "column",
        gap: "4px",
        pointerEvents: "none",
    },
} satisfies StyleSet

/** Display name of a basemap (the language's label, else English, else the first one) */
export const BasemapLabelOf = (b: BasemapDefinition, locale: string) => b.label[locale] ?? b.label.en_US ?? Object.values(b.label)[0] ?? b.id

/**
 * Shows the attribution of a basemap (the source's attribution, written in HTML and containing links) as text and links only.
 * It is not put into innerHTML (an administrator can add basemap definitions). Only http and https links are used.
 */
const AttributionText = ({ html }: { html: string }) => {
    const nodes = useMemo(() => Array.from(new DOMParser().parseFromString(html, "text/html").body.childNodes), [html])
    return nodes.map((n, i) => {
        const href = n instanceof HTMLAnchorElement ? n.getAttribute("href") ?? "" : ""
        return /^https?:\/\//.test(href)
            ? <Link key={i} href={href} target="_blank" rel="noopener noreferrer">{n.textContent}</Link>
            : <span key={i}>{n.textContent}</span>
    })
}

const NO_LAYERS: UserLayer[] = []
/**
 * Color of the placeholder for loading and heavy tiles: a desaturated, slightly warm gray (about the shade of a rubber wall).
 * It looks different depending on whether the basemap is light or dark, so each theme has its own. Heavy tiles use the same color and are told apart by line width, strength and border.
 */
const RUBBER = { light: "#55524c", dark: "#8f8b83" } as const
const NO_SUMMARY: LoadingSummary = { heavy: 0, heavySeconds: 0, failed: [], loading: [] }
/** Show the progress bar when loading takes longer than this (ms) */
const PROGRESS_DELAY_MS = 300
/** Default maxzoom of a vector source (style-spec) */
const MAX_SOURCE_ZOOM = 22
/** Failures that do not go away when retried (the tile server has no such layer: GC or deletion) */
const NOT_FOUND_STATUS = [404]
const summaryKeyOf = (s: LoadingSummary) => `${s.heavy}|${s.heavySeconds}|${s.failed.map(f => `${f.source}/${f.z}/${f.x}/${f.y}:${f.status}`).join(",")}`

/** View when the settings have no initial view (the whole world) or are not read yet */
const WORLD_VIEW = { center: [0, 20] as [number, number], zoom: 1 }
/** Angle the tilt button tilts to (MapLibre's default maxPitch) */
const TILTED_PITCH = 60

/** Applies the map's initial view (the user's main region, else default_view of GET /system/map; see main_region.ts). A bbox is fitted */
const applyView = (map: maplibregl.Map, view: MapViewSetting | null) => {
    if (view && "bbox" in view) {
        FitMapTo(map, view.bbox, { padding: 20, duration: 0 })
    } else {
        map.jumpTo(view ?? WORLD_VIEW)
    }
}

type Props = {
    /** Screen purpose. The basemap list narrowing, the default and where the choice is remembered are per purpose */
    purpose: MapPurpose
    /** Data to overlay (bottom first) */
    userLayers?: UserLayer[]
    /** Called when the map is created (after load) and with null when destroyed. Events and camera operations are done on the map received here */
    onMapChange?: (map: maplibregl.Map | null) => void
    /** Elements placed over the map (absolutely positioned) */
    children?: ReactNode
    /** Basemap id held from outside (null means the user's preference, then the theme default). Pass together with onBasemapChange */
    basemap?: string | null
    /** Called when a basemap is chosen (when passed, the choice is not remembered in localStorage) */
    onBasemapChange?: (id: string) => void
    /** Notices shown at the bottom edge of the map (Alert etc.; stacked in the same place as the tile loading notice) */
    notices?: ReactNode
    /** Settings used instead of GET /system/map (trial display of basemaps in setup and system settings; shown even before sign-in) */
    settings?: MapSettings
    /** Called when the basemap shown (with tone and colors resolved) is decided or changes, so colors kazamap draws can match the basemap */
    onBasemapResolved?: (basemap: ResolvedBasemap | null) => void
    /** Shows the minimap (data section and map section). bbox is the extent to fix the minimap to (what is being viewed, or the item list of the map) */
    minimap?: { bbox: LonLatBoxes | null, color: string } | null
    /**
     * Paper map for print (print/). Created with the view's viewpoint; the buttons, scale, attribution, progress and bottom notices are not shown
     * (scale, bearing and attribution are drawn in the paper's HTML). preserveDrawingBuffer is on so the drawn picture can be captured, and the canvas limit is raised to maxCanvasSize. Read only when created.
     */
    print?: { view: MapViewState, maxCanvasSize: [number, number] } | null
}

/** Zoom, compass and scale controls added to the map (removed and added again when the language changes) */
const uiControls = new WeakMap<maplibregl.Map, maplibregl.IControl[]>()
const addUiControls = (map: maplibregl.Map) => {
    // The compass also shows pitch, and clicking it resets both north and pitch (to recover when the user is lost; visualizePitch -> resetNorthPitch)
    const nav = new maplibregl.NavigationControl({ showCompass: true, visualizePitch: true })
    const scale = new maplibregl.ScaleControl({})
    map.addControl(nav, "top-right")
    map.addControl(scale, "bottom-left")
    uiControls.set(map, [nav, scale])
}

/** MapLibre map with a basemap switch. Assembles basemap and userLayers into one style and applies only the differences */
export const MapView = ({ purpose, userLayers = NO_LAYERS, onMapChange, children, basemap: controlled, onBasemapChange, notices, settings: given, onBasemapResolved, minimap, print }: Props) => {
    const { map: L } = useMainLocale()
    const locale = useLocaleKey()
    // Text of the zoom, compass and scale controls (screen reader names and tooltips)
    const uiStrings = useLocale().maplibre
    const uiStringsRef = useRef(uiStrings)
    const theme = useTheme()
    const fetched = useMapSettings(!given)
    const settings = given ? { data: given } : fetched
    const containerRef = useRef<HTMLDivElement>(null)
    const mapRef = useRef<maplibregl.Map | null>(null)
    const onMapChangeRef = useRef(onMapChange)
    useEffect(() => { onMapChangeRef.current = onMapChange }, [onMapChange])

    // ---- Choosing the basemap (held from outside, then the user's choice, then the default for purpose and theme) ----
    const [stored, setStored] = useState<string | null>(() => readBasemap(purpose))
    const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)
    // Attribution of the data (text held by userLayers; the same text only once). Shown on click and can be copied
    const attributions = useMemo(() => _.uniq(userLayers.flatMap(u => u.attribution ? [u.attribution] : [])), [userLayers])
    const [sourcesAnchor, setSourcesAnchor] = useState<HTMLElement | null>(null)
    const [copied, setCopied] = useState<string | null>(null)
    const copy = (text: string) => void CopyText(text).then(ok => setCopied(ok ? text : null))
    const all = useMemo(() => settings.data?.basemaps ?? [], [settings.data])
    const usable = useMemo(() => all.filter(b => BasemapUsable(b, purpose)), [all, purpose])
    const fallback = settings.data?.purpose_defaults[purpose][theme.palette.mode === "dark" ? "dark" : "light"]
    const basemap = useMemo(
        // A choice held from outside (a saved map) is not narrowed by purpose. The user's own preference falls back to the default when it is no longer usable for that purpose
        () => (controlled ? all.find(b => b.id === controlled) : usable.find(b => b.id === stored)) ?? all.find(b => b.id === fallback) ?? usable[0],
        [all, usable, controlled, stored, fallback],
    )
    useEffect(() => { onBasemapResolved?.(basemap ?? null) }, [basemap, onBasemapResolved])
    // Switch list: what can be chosen for that purpose (if the one shown is not in it, it is added at its position in the original order)
    const available = useMemo(() => all.filter(b => b.id === basemap?.id || BasemapUsable(b, purpose)), [all, basemap, purpose])
    const choose = (id: string) => {
        if (onBasemapChange) {
            onBasemapChange(id)
        } else {
            setStored(id)
            writeStorage(BASEMAP_KEY(purpose), id)
        }
        setMenuAnchor(null)
    }

    // A basemap of type style fetches its JSON
    const external = useQuery(BasemapStyleQuery(BasemapStyleUrl(basemap, locale)))

    // ---- Assembling the style ----
    const background = theme.palette.background.default
    const glyphs = settings.data?.glyphs ? absoluteTileUrl(settings.data.glyphs) : null
    const fonts = useMemo(() => ({ served: ServedFonts(settings.data), fallback: DefaultFontFor(settings.data, locale) }), [settings.data, locale])
    const { palette } = theme
    const loadingColors = useMemo<LoadingColors>(() => {
        const rubber = RUBBER[palette.mode]
        return { loading: rubber, heavy: rubber, failed: palette.error.main }
    }, [palette])
    // Style with only the basemap (the minimap uses it too)
    const basemapStyle = useMemo<StyleSpecification>(() => {
        const base = BasemapStyleOf(basemap, external.data, background)
        const glyphsUrl = glyphs ?? base.glyphs
        return {
            version: 8,
            ...(glyphsUrl ? { glyphs: glyphsUrl } : {}),
            ...(base.sprite ? { sprite: base.sprite } : {}),
            sources: base.sources,
            layers: base.layers,
        }
    }, [basemap, external.data, background, glyphs])
    const style = useMemo<StyleSpecification>(() => {
        const base = basemapStyle
        const loading = loadingStyle(loadingColors)
        return {
            ...base,
            sources: {
                ...base.sources,
                ...Object.fromEntries(userLayers.map(u => [userSourceId(u.id), u.source])),
                [LOADING_SOURCE_ID]: loading.source,
            },
            layers: [
                ...base.layers,
                ...userLayers.flatMap(u => u.layers.map(l =>
                    ResolveTextFont({ ...l, id: userLayerId(u.id, l.id), source: userSourceId(u.id) } as LayerSpecification, fonts.served, fonts.fallback))),
                ...loading.layers,
            ],
        }
    }, [basemapStyle, userLayers, fonts, loadingColors])


    // Whether it is tilted (the button's label is what pressing it will give: "3D" when looking straight down, "2D" when tilted). The button is made prominent when there are extruded polygons (fill-extrusion) and the view is straight down (it never tilts by itself)
    const [pitched, setPitched] = useState(false)
    const extruded = useMemo(() => userLayers.some(u => u.layers.some(l => l.type === "fill-extrusion")), [userLayers])
    const tilt = () => mapRef.current?.easeTo({ pitch: pitched ? 0 : TILTED_PITCH })

    // ---- Creating and destroying the map (once; style changes are applied by the effects below as differences) ----
    const initialStyle = useRef(style)
    // The map that was created (passed to the minimap)
    const [createdMap, setCreatedMap] = useState<maplibregl.Map | null>(null)
    // Whether the initial view was applied (once; a print map is created with the view that was passed)
    const viewApplied = useRef(!!print)
    const printRef = useRef(print)
    // Camera right after creation. It is created with the whole world (WORLD_VIEW), but when the container is tall MapLibre raises the zoom to fit the world's height (constrain),
    // so comparing with WORLD_VIEW would wrongly say it moved (on large screens the initial view was not applied). Compare with the actual values
    const initialCamera = useRef<{ zoom: number, lng: number, lat: number } | null>(null)
    useEffect(() => {
        if (!containerRef.current) { return }
        const printing = printRef.current
        const map = new maplibregl.Map({
            container: containerRef.current,
            style: initialStyle.current,
            ...(printing ? printing.view : WORLD_VIEW),
            // The basemap's attribution is shown in the "Sources" button at the bottom right together with the data's, not in MapLibre's info icon
            attributionControl: false,
            localIdeographFontFamily: false,
            locale: uiStringsRef.current,
            // Everything beyond the source's maxzoom is overscaled (same as up to maplibre-gl 5. The default 4 of version 6 re-slices with geojson-vt down to 4 levels before the map's maxZoom,
            // which disagrees with click hit testing (queryRenderedFeatures), the loading placeholder tiles, and rasters drawn by the tile server (maplibre-native))
            zoomLevelsToOverscale: undefined,
            ...(printing ? { canvasContextAttributes: { preserveDrawingBuffer: true }, maxCanvasSize: printing.maxCanvasSize } : {}),
        })
        initialCamera.current = { zoom: map.getZoom(), ...map.getCenter() }
        map.on("pitch", () => setPitched(map.getPitch() > 0))
        if (!printing) {
            addUiControls(map)
        }
        // The hatched placeholder image is made when used (the id differs per state and color, and the color can be told from the id; if it is missing after setStyle recreates things, it is called again).
        // Since maplibre-gl 6, styleimagemissing is only a notification, so the image is added with a resolver
        map.setMissingStyleImageResolver(id => {
            const pattern = LoadingPatternOf(id)
            if (!pattern || map.hasImage(id)) { return }
            const image = LoadingPattern(pattern.state, pattern.color, window.devicePixelRatio)
            if (image) { map.addImage(id, image, { pixelRatio: window.devicePixelRatio }) }
        })
        mapRef.current = map
        // The minimap is shown at once (load waits until tiles are drawn, so it is slow; the minimap uses only the camera and the container)
        setCreatedMap(map)
        map.once("load", () => onMapChangeRef.current?.(map))
        return () => {
            setCreatedMap(null)
            onMapChangeRef.current?.(null)
            mapRef.current = null
            // The initial view is applied to a recreated map too (in a StrictMode recreate, when the settings were already read, as in a dialog map, it was applied only to the one that was destroyed)
            viewApplied.current = !!printing
            map.remove()
        }
    }, [])

    // When the language changes, the controls' text is replaced (maplibre reads the locale when a control is added, so the table is replaced and the controls are added again. The map is not recreated)
    useEffect(() => {
        const map = mapRef.current
        if (!map || uiStringsRef.current === uiStrings) { return }
        uiStringsRef.current = uiStrings
        Object.assign(map._locale, uiStrings)
        map.getCanvas().setAttribute("aria-label", uiStrings["Map.Title"])
        if (printRef.current) { return }
        for (const c of uiControls.get(map) ?? []) { map.removeControl(c) }
        addUiControls(map)
    }, [uiStrings])

    // ---- Placeholder for loading tiles ----
    // Shape of the URL of kazamap tiles of its own sources (requests of other maps are not picked up)
    const sources = useMemo(() => userLayers.flatMap((u): LoadingSource[] => {
        const source = u.source
        if (source.type !== "vector") { return [] }
        return (source.tiles ?? []).filter(isKazamapTileUrl)
            .map(t => ({ id: userSourceId(u.id), match: TileUrlMatcher(t), minzoom: source.minzoom ?? 0, maxzoom: source.maxzoom ?? MAX_SOURCE_ZOOM }))
    }), [userLayers])
    // Notice at the bottom edge (heavy, failed; redrawn only when the contents change)
    const [summary, setSummary] = useState<LoadingSummary>(NO_SUMMARY)
    // Progress (0 to 1; null is not shown)
    const [progress, setProgress] = useState<number | null>(null)
    useEffect(() => {
        const map = mapRef.current
        if (!map) { return }
        // Tiles requested in this round of loading (until loading reaches 0) and the start time
        const burst = new Set<string>()
        let burstStart = 0
        let delay = 0
        // What was applied last (null means unknown, so always apply. When sources change, the placeholder of the previous map's source may remain)
        let shown: string | null = null
        let summaryKey = ""
        const update = () => {
            const { data, key, summary: next } = LoadingFeatures(PendingTiles(), FailedTiles(), sources, map.getZoom(), performance.now())
            const nextKey = summaryKeyOf(next)
            if (nextKey !== summaryKey) {
                summaryKey = nextKey
                setSummary(next)
            }
            if (!next.loading.length) {
                burst.clear()
                clearTimeout(delay)
                delay = 0
                setProgress(null)
            } else {
                if (!burst.size) {
                    burstStart = performance.now()
                    // Even without a notification, the bar is shown when the wait has ended
                    delay = window.setTimeout(update, PROGRESS_DELAY_MS)
                }
                next.loading.forEach(k => burst.add(k))
                const shownBar = performance.now() - burstStart >= PROGRESS_DELAY_MS
                // In 1% steps to reduce redraws
                // When two maps fetch the same tile at once (the shape editing screen and the main map show the same table layer), the same key is added twice while loading
                setProgress(shownBar ? Math.round((burst.size - new Set(next.loading).size) / burst.size * 100) / 100 : null)
            }
            const source = map.getSource(LOADING_SOURCE_ID) as GeoJSONSource | undefined
            if (!source || key === shown) { return }
            shown = key
            source.setData(data)
        }
        const reset = () => {
            shown = null
            update()
        }
        update()
        // Before the first style has been read there is no source
        map.on("load", reset)
        // Only tiles of the current zoom are drawn, so it is redrawn when the zoom changes
        map.on("zoom", update)
        const unsubscribe = SubscribePendingTiles(update)
        return () => {
            map.off("load", reset)
            map.off("zoom", update)
            unsubscribe()
            clearTimeout(delay)
            setProgress(null)
        }
    }, [sources])

    // Whether the view is zoomed out past the minimum zoom of a raster basemap. Below it MapLibre fetches no tiles and draws nothing (it does not shrink tiles of the higher zoom).
    // Map operations are not restricted; only a message is shown at the bottom edge
    const minzoom = basemap?.type === "raster" ? basemap.minzoom : undefined
    const [belowMin, setBelowMin] = useState(false)
    useEffect(() => {
        const map = mapRef.current
        if (!map || !minzoom) {
            setBelowMin(false)
            return
        }
        const update = () => setBelowMin(map.getZoom() < minzoom)
        update()
        map.on("zoom", update)
        return () => { map.off("zoom", update) }
    }, [minzoom])

    // Re-fetch failed tiles (MapLibre's public API; errored tiles are re-fetched too).
    // Forget the failures below it first (when zooming out and re-fetching the parent, a remaining failure of a child would be refused as a request for the parent)
    const retry = useCallback((targets: readonly Omit<FailedTarget, "status">[]) => {
        const map = mapRef.current
        if (!map) { return }
        targets.forEach(t => ForgetFailedBelow(t.url))
        for (const [source, tiles] of Object.entries(_.groupBy(targets, t => t.source))) {
            if (!map.getSource(source)) { continue }
            map.refreshTiles(source, tiles.map(({ z, x, y }) => ({ z, x, y })))
        }
    }, [])
    // Clicking a failure marker re-fetches only that tile
    useEffect(() => {
        const map = mapRef.current
        if (!map) { return }
        const onClick = (e: MapLayerMouseEvent) => {
            const targets = (e.features ?? [])
                .map(f => f.properties)
                .filter(p => p.state === "failed" && typeof p.source === "string" && typeof p.url === "string")
                .map(p => ({ url: p.url as string, source: p.source as string, z: Number(p.z), x: Number(p.x), y: Number(p.y) }))
            if (targets.length) { retry(targets) }
        }
        map.on("click", LOADING_LAYER_ID, onClick)
        return () => { map.off("click", LOADING_LAYER_ID, onClick) }
    }, [retry])
    // A 404 that does not go away when retried (the tile server has no such layer) is shown separately
    const failed = summary.failed.filter(f => !NOT_FOUND_STATUS.includes(f.status))
    const notFound = summary.failed.length - failed.length

    // The initial view is applied once, when the settings have been read. If the camera already moved before that (a saved map's view, fitting to data, or the user's operation), it is not applied.
    // The user's main region (My account) wins over the default. The trial display (given) uses the administrator's setting as it is
    const mainRegion = useMainRegion()
    const defaultView = settings.data === undefined ? undefined
        : given ? settings.data?.default_view ?? null
            : InitialMapView(mainRegion, settings.data?.default_view ?? null)
    useEffect(() => {
        const map = mapRef.current
        const initial = initialCamera.current
        if (!map || !initial || defaultView === undefined || viewApplied.current) { return }
        viewApplied.current = true
        const center = map.getCenter()
        const moved = map.getZoom() !== initial.zoom || center.lng !== initial.lng || center.lat !== initial.lat
        if (!moved) { applyView(map, defaultView) }
    }, [defaultView])

    // Where basemap label fonts are fetched from (recreated when the basemap changes). Glyph requests come after the style is applied, so this is applied before setStyle.
    // MapLibre remembers what it fetched once per fontstack and range (failures too). Even if the basemap changes to one that serves a fontstack of the same name from another host, it uses what was fetched first
    const basemapGlyphs = basemap?.type === "style" ? external.data?.glyphs : null
    const router = useMemo(() => glyphRouter(glyphs, fonts.served, basemapGlyphs), [glyphs, fonts.served, basemapGlyphs])
    useEffect(() => {
        mapRef.current?.setTransformRequest(router)
    }, [router])
    // Width of the minimap (the bottom notice moves to its right)
    const [minimapSpace, setMinimapSpace] = useState(0)

    useEffect(() => {
        // Apply only the difference (changing the basemap keeps userLayers, the view and events). MapLibre recreates for changes that cannot be diffed
        mapRef.current?.setStyle(style, { diff: true, transformStyle })
    }, [style])

    // Basemap attribution (the attribution of the basemap's sources. For a TileJSON url it arrives after it is read, so it is picked up again at every sourcedata)
    const [basemapAttributions, setBasemapAttributions] = useState<string[]>([])
    useEffect(() => {
        const map = mapRef.current
        if (!map || print) { return }
        const ids = Object.keys(basemapStyle.sources)
        const collect = () => {
            const next = _.uniq(ids.flatMap(id => {
                const text = (map.getSource(id) as { attribution?: string } | undefined)?.attribution
                return text ? [text] : []
            }))
            setBasemapAttributions(prev => _.isEqual(prev, next) ? prev : next)
        }
        collect()
        map.on("sourcedata", collect)
        return () => { map.off("sourcedata", collect) }
    }, [basemapStyle, print])

    return (
        <Box style={styles.root} sx={{ bgcolor: "background.default" }}>
            <div ref={containerRef} style={styles.canvas} />
            {!print && <Tooltip title={pitched ? L.tilt.flat : L.tilt.tilted} placement="left">
                <IconButton
                    size="small"
                    onClick={tilt}
                    style={styles.tilt}
                    sx={extruded && !pitched
                        ? { bgcolor: "primary.main", color: "primary.contrastText", boxShadow: 1, "&:hover": { bgcolor: "primary.dark" } }
                        : { bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                    aria-label={pitched ? L.tilt.flat : L.tilt.tilted}
                >
                    <Typography component="span" sx={{ fontSize: "0.75rem", fontWeight: 700, lineHeight: "20px", width: 20 }}>{pitched ? "2D" : "3D"}</Typography>
                </IconButton>
            </Tooltip>}
            {/* If the current basemap is a stale blank basemap, the button is shown even when there is only one choice, with a yellow dot */}
            {!print && (available.length > 1 || IsStaleBasemap(basemap)) && basemap && (
                <>
                    <Tooltip title={[`${L.basemap}: ${BasemapLabelOf(basemap, locale)}`, StaleBasemapText(basemap, L)].filter(Boolean).join("\n")} placement="left"
                        slotProps={{ tooltip: { sx: { whiteSpace: "pre-line" } } }}>
                        <IconButton
                            size="small"
                            onClick={e => setMenuAnchor(e.currentTarget)}
                            style={styles.basemap}
                            data-tour={purpose === "view" ? "map.basemap" : undefined}
                            sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                            aria-label={L.basemap}
                        >
                            {/* A grid (tiles), not stacked sheets (layers) nor a globe (language) */}
                            <Badge color="warning" variant="dot" invisible={!IsStaleBasemap(basemap)}>
                                <Icon.Basemap fontSize="small" />
                            </Badge>
                        </IconButton>
                    </Tooltip>
                    <Menu anchorEl={menuAnchor} open={!!menuAnchor} onClose={() => setMenuAnchor(null)}>
                        {available.map(b => (
                            <MenuItem key={b.id} dense selected={b.id === basemap.id} onClick={() => choose(b.id)}><BasemapOption label={BasemapLabelOf(b, locale)} basemap={b} /></MenuItem>
                        ))}
                    </Menu>
                </>
            )}
            {!print && (attributions.length > 0 || basemapAttributions.length > 0) && (
                <>
                    <Tooltip title={L.sources.title} placement="left">
                        <IconButton
                            size="small"
                            onClick={e => { setCopied(null); setSourcesAnchor(e.currentTarget) }}
                            style={styles.sources}
                            sx={{ bgcolor: "background.paper", boxShadow: 1, "&:hover": { bgcolor: "background.paper" } }}
                            aria-label={L.sources.title}
                        >
                            <Icon.Info fontSize="small" />
                        </IconButton>
                    </Tooltip>
                    <Popover
                        open={!!sourcesAnchor}
                        anchorEl={sourcesAnchor}
                        onClose={() => setSourcesAnchor(null)}
                        anchorOrigin={{ vertical: "top", horizontal: "right" }}
                        transformOrigin={{ vertical: "bottom", horizontal: "right" }}
                    >
                        <Stack spacing={1} style={styles.sourcesBody}>
                            <Typography variant="subtitle2">{L.sources.title}</Typography>
                            {basemapAttributions.length > 0 && (
                                <Box>
                                    <Typography variant="caption" component="div" sx={{ color: "text.secondary" }}>
                                        {basemap ? `${L.sources.basemap}${LabelSeparator()}${BasemapLabelOf(basemap, locale)}` : L.sources.basemap}
                                    </Typography>
                                    {basemapAttributions.map(html => (
                                        <Typography key={html} variant="body2" sx={{ wordBreak: "break-all" }}><AttributionText html={html} /></Typography>
                                    ))}
                                </Box>
                            )}
                            {attributions.length > 0 && (
                                <Box>
                                    <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                                        <Typography variant="caption" component="div" sx={{ flex: 1, color: "text.secondary" }}>{L.sources.data}</Typography>
                                        {attributions.length > 1 && (
                                            <Button size="small" startIcon={<Icon.Copy />} onClick={() => copy(attributions.join("\n"))}>
                                                {copied === attributions.join("\n") ? L.sources.copied : L.sources.copy_all}
                                            </Button>
                                        )}
                                    </Stack>
                                    {attributions.map(text => (
                                        <Stack key={text} direction="row" spacing={0.5} sx={{ alignItems: "flex-start" }}>
                                            <Typography variant="body2" sx={{ flex: 1, wordBreak: "break-all" }}>{text}</Typography>
                                            <Tooltip title={copied === text ? L.sources.copied : L.sources.copy}>
                                                <IconButton size="small" aria-label={L.sources.copy} onClick={() => copy(text)}><Icon.Copy fontSize="inherit" /></IconButton>
                                            </Tooltip>
                                        </Stack>
                                    ))}
                                    <Typography variant="caption" component="div" sx={{ color: "text.secondary", mt: 0.5 }}>{L.sources.hint}</Typography>
                                </Box>
                            )}
                        </Stack>
                    </Popover>
                </>
            )}
            {!print && progress !== null && <LinearProgress variant="determinate" value={progress * 100} style={styles.progress} />}
            {children}
            {!print && minimap && (
                <MapMinimap map={createdMap} style={basemapStyle} transformRequest={router ?? undefined} minzoom={minzoom} bbox={minimap.bbox} color={minimap.color} onSpaceChange={setMinimapSpace} />
            )}
            {!print && <Box
                style={{ ...styles.notice, ...(attributions.length > 0 || basemapAttributions.length > 0 ? styles.noticeBesideSources : {}), ...(minimap && minimapSpace ? { insetInlineStart: `${minimapSpace}px` } : {}) }}
                sx={{ "& > *": { pointerEvents: "auto" } }}
            >
                {/* The heavy tile notice is at the bottom center (not overlapping the minimap and the scale) */}
                {summary.heavy > 0 && (
                    <Alert severity="info" icon={<CircularProgress size={16} color="inherit" />} sx={{ py: 0, alignSelf: "center" }}>
                        {L.tiles.heavy.replace("{n}", summary.heavy.toLocaleString()).replace("{s}", summary.heavySeconds.toLocaleString())}
                    </Alert>
                )}
                {failed.length > 0 && (
                    <Alert
                        severity="warning"
                        sx={{ py: 0, whiteSpace: "pre-line" }}
                        action={<Button color="inherit" size="small" onClick={() => retry(failed)}>{L.tiles.retry}</Button>}
                    >
                        {L.tiles.failed.replace("{n}", failed.length.toLocaleString())}
                    </Alert>
                )}
                {notFound > 0 && <Alert severity="warning" sx={{ py: 0 }}>{L.tiles.not_found}</Alert>}
                {belowMin && basemap && minzoom && (
                    <Alert severity="info" sx={{ py: 0 }}>{L.tiles.basemap_minzoom.replace("{name}", BasemapLabelOf(basemap, locale)).replace("{z}", String(minzoom))}</Alert>
                )}
                {notices}
            </Box>}
        </Box>
    )
}
