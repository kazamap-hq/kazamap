import UseApiManager from "@_manager/api"
import { useTheme } from "@mui/material"
import { useQuery } from "@tanstack/react-query"
import _ from "ansuko"
import { CanUseLabelPoints, type KazaLayer, LabelSourceLayerOf, OverviewHeatmapOf, SplitPolygonLabels, StyleMinzoom, ToMaplibreLayers, latest } from "kazamap-shared/style"
import type { Layer, LayerStyle } from "kazamap-shared/types/layers"
import type { MapSettings, ResolvedBasemap } from "kazamap-shared/types/map"
import { ImportSourceMetaOf, TableAttributionOf } from "kazamap-shared/types/import"
import type { TableListItem, TableOverviewLevel } from "kazamap-shared/types/tables"
import { BoxesOfPoints, FitBoundsOf, type LonLatBoxes, SplitBBox } from "kazamap-shared/helpers/lonlat_box"
import type { FitBoundsOptions, LayerSpecification, SourceSpecification, StyleSpecification } from "maplibre-gl"
import type * as maplibregl from "maplibre-gl"
import { useEffect, useMemo, useRef, useState } from "react"
import { TILE_PROTOCOL_PREFIX } from "../tile_loading"
import { type DefaultLayerOptions, type GeomKind, type HighlightColors, geomKind, highlightExtrusions, highlightLayers, initialStyle } from "../layer/default_layers"

// Types and ids of userLayer used by MapView (index.tsx), default styles, and fetching of map settings. Non-component code lives here because of Fast Refresh.

/** Each member of the LayerSpecification union without source (applying Omit directly would leave only the keys common to all members) */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
export type UserLayerSpec = DistributiveOmit<LayerSpecification, "source">

/** Data to overlay. The source of layers is replaced with this id */
export interface UserLayer {
    id: string
    source: SourceSpecification
    layers: UserLayerSpec[]
    /** Attribution text of the data (from tables imported by a scenario; shown in the corner's "data attribution") */
    attribution?: string
}

/** Ids of the source / layer of a userLayer (prefixed so they do not collide with the basemap style) */
export const userSourceId = (id: string) => `kazamap:user:${id}`
export const userLayerId = (id: string, layer: string) => `kazamap:user:${id}:${layer}`

/** Map settings (the list of basemaps, etc.). Shared by all screens */
export const useMapSettings = (enabled = true) => {
    const { GetFirst } = UseApiManager()
    return useQuery({
        queryKey: ["system", "map"],
        queryFn: () => GetFirst<MapSettings>("system/map").then(r => r ?? null),
        staleTime: Infinity,
        enabled,
    })
}

/**
 * Style URL of a basemap of type style. A blank basemap built from a master (generated) gets the UI language as ?locale=
 * (the api then swaps name references so name_<locale> is looked at first). Other basemaps keep their url. null when it is not a style.
 */
export const BasemapStyleUrl = (b: Pick<ResolvedBasemap, "type" | "url" | "generated"> | null | undefined, locale: string): string | null => {
    if (b?.type !== "style" || !b.url) { return null }
    return b.generated ? `${b.url}${b.url.includes("?") ? "&" : "?"}locale=${encodeURIComponent(locale)}` : b.url
}

/** Fetches the JSON of a style-type basemap (MapView and the setup trial display share the same cache) */
export const BasemapStyleQuery = (url: string | null | undefined) => ({
    queryKey: ["basemap_style", url ?? null],
    queryFn: () => fetch(url!).then(r => r.json() as Promise<StyleSpecification>),
    enabled: !!url,
    staleTime: Infinity,
})

/**
 * Attribution text of a table (properties.source.attribution of tables_info) in the form attached to a userLayer. Empty for a table without attribution.
 * For a table whose code_join uses a region master, the master's attribution follows (properties.code_join_master).
 * MapView collects the attribution of userLayers and shows it as text from the corner icon (not put in the MapLibre source attribution).
 */
export const LayerAttribution = (properties: Record<string, unknown> | null | undefined): { attribution?: string } => {
    const attribution = TableAttributionOf(properties)
    return attribution ? { attribution } : {}
}

/** Picks out only attribution (empty when missing) */
export const AttributionOf = (entry: { attribution?: string } | undefined): { attribution?: string } =>
    entry?.attribution ? { attribution: entry.attribution } : {}

/** Table uid to attribution (only tables imported by an open data scenario or joined with a region master; from the table list; source is the scenario's attribution) */
export const useTableSources = () => {
    const { GetRows } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    return useMemo(() => new Map((tables.data ?? []).flatMap(t => {
        const attribution = LayerAttribution(t.properties)
        return attribution.attribution ? [[t.uid, { source: ImportSourceMetaOf(t.properties), ...attribution }] as const] : []
    })), [tables.data])
}

/** Table uid to display name (only tables that have one; from the table list; used for names of temporarily overlaid items and items in the map) */
export const useTableDisplayNames = () => {
    const { GetRows } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    return useMemo(() => new Map((tables.data ?? []).flatMap(t => t.display_name ? [[t.uid, t.display_name] as const] : [])), [tables.data])
}

/**
 * Whether the table is empty (estimated rows 0). Things that show no count, such as views, are not considered.
 * An empty table is marked gray, not as a warning: a freshly created table is normally empty.
 */
export const IsEmptyTable = (t: TableListItem) => t.reltuples === 0 && ["table", "partitioned", "mview"].includes(t.table_type)

/** Uids of empty tables (to gray out "0 features" in the map's list; same query as useTableDisplayNames) */
export const useEmptyTableUids = () => {
    const { GetRows } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    return useMemo(() => new Set((tables.data ?? []).filter(IsEmptyTable).map(t => t.uid)), [tables.data])
}

/** Table uid to "schema.table" (the second line of table rows in the map's list; same query as useTableDisplayNames) */
export const useTableQualifiedNames = () => {
    const { GetRows } = UseApiManager()
    const tables = useQuery({ queryKey: ["tables"], queryFn: () => GetRows<TableListItem>("tables") })
    return useMemo(() => new Map((tables.data ?? []).map(t => [t.uid, `${t.table_schema}.${t.table_name}`] as const)), [tables.data])
}

/**
 * Map colors (from the theme). table: tables, query: query results (a color that stays distinguishable when overlaid on a table),
 * selected / hover: highlights (hover is distinguishable from both the selected orange and the normal blue; the secondary cyan is too close to blue to tell apart on lines)
 */
export const useMapColors = () => {
    const { palette } = useTheme()
    return useMemo(() => ({
        table: palette.primary.main,
        query: palette.secondary.main,
        highlight: { selected: palette.warning.main, hover: palette.success.main } satisfies HighlightColors,
    }), [palette])
}

/** The user's own layer list (GET /layers). Invalidate ['layers'] after saving or deleting */
/** Interval and count for refetching the list while zoom-simplified display levels of a saved layer are being built (same as the levels in the table screen; see table/layer_query.ts) */
const LAYERS_OVERVIEW_POLL_MS = 3000
const LAYERS_OVERVIEW_POLL_LIMIT = 200

/**
 * The admin's "all" layer list (GET /layers?all=1: everyone's layers; access is always owner). Do not use unless admin
 * (the api ignores it and returns the same as useLayers).
 */
export const useAllLayers = (enabled: boolean) => {
    const { GetRows } = UseApiManager()
    return useQuery({ queryKey: ["layers", "all"], queryFn: () => GetRows<Layer>("layers", { all: 1 }), enabled, staleTime: 60_000 })
}

/** The user's own layer list; also refetches while zoom-simplified display levels are being built */
export const useLayers = (enabled = true) => {
    const { GetRows } = UseApiManager()
    // dataUpdateCount when a refetch started (counts refetches; not used for rendering)
    const pollFrom = useRef<number | null>(null)
    return useQuery({
        queryKey: ["layers"], queryFn: () => GetRows<Layer>("layers"), enabled, staleTime: 60_000,
        // While a layer is building zoom-simplified display levels, refetch until they are done (drawing then starts with the levels)
        refetchInterval: q => {
            if (!q.state.data?.some(l => l.overview?.levels?.some(v => v.building))) {
                pollFrom.current = null
                return false
            }
            pollFrom.current ??= q.state.dataUpdateCount
            return q.state.dataUpdateCount - pollFrom.current < LAYERS_OVERVIEW_POLL_LIMIT ? LAYERS_OVERVIEW_POLL_MS : false
        },
    })
}

/** MapLibre fetches tiles in a worker, so a relative URL is made absolute (appended as a string so {z} etc. are not URL-encoded) */
export const absoluteTileUrl = (url: string) => url.startsWith("/") ? `${window.location.origin}${url}` : url

/**
 * URL to put in the tiles of a vector source for kazamap tiles (tile-server /tiles/, the API's tile_url). Prefixed with kzt:// so tile loading is counted
 * (tile_loading.ts: a placeholder is drawn on loading tiles). Not for glyphs or COG (cog://).
 */
export const kazamapTileUrl = (url: string) => `${TILE_PROTOCOL_PREFIX}${absoluteTileUrl(url)}`

// The default styles are in default_layers.ts (it does not import react etc., so the api's golden test style.ts can import it too)
export { type DefaultLayerOptions, type GeomKind, type HighlightColors, DEFAULT_FILL_OPACITY, POINT_STROKE_COLOR, highlightLayers, initialStyle, isHighlightLayer, geomKind } from "../layer/default_layers"

/** Ends of a layer's zoom range (the minimum of minzoom and the maximum of maxzoom in the spec) */
const ZOOM_RANGE = { min: latest.layer.minzoom.minimum, max: latest.layer.maxzoom.maximum }

/**
 * Sublayers in kazamap format to the layers of a userLayer (source is dropped because MapView replaces it). sourceLayer is for tiles.
 * minzoom / maxzoom are filled with the ends of the range even when not written: MapLibre's setStyle (diff) turns removing a zoom range into
 * setLayerZoomRange(id, undefined, undefined), which ignores the removed value, so removing minzoom in the style editor would leave the previous value.
 * Only for what is passed to rendering; not put into the saved style.
 */
export const toUserLayerSpecs = (layers: readonly KazaLayer[], sourceLayer?: string): UserLayerSpec[] =>
    ToMaplibreLayers(layers, { sourceId: "", sourceLayer })
        .map(l => ({ minzoom: ZOOM_RANGE.min, maxzoom: ZOOM_RANGE.max, ..._.omit(l, ["source"]) }) as UserLayerSpec)

/** Style in the saved form (map_layers.style) */
export const toLayerStyle = (layers: KazaLayer[]): LayerStyle => ({ type: "kazamap", style: { version: 1, layers } })

/**
 * Style (sublayers in kazamap format) of a saved layer. When style is null (a query tab save made before a style was saved) it is the initial style
 * for the geometry type and the representative color (fallbackColor if none). The style editor also starts from this.
 */
export const layerStyleOf = (layer: Layer, fallbackColor: string, options?: DefaultLayerOptions): KazaLayer[] =>
    layer.style?.style.layers ?? initialStyle(geomKind(layer.geom_type ?? "Geometry"), layer.color ?? fallbackColor, options)

/** Replaces only the layer's style so the style being edited is drawn (unchanged when the draft is for another layer) */
export const withDraftStyle = (layer: Layer, draft: StyleDraft | null | undefined): Layer =>
    draft?.uid === layer.uid ? { ...layer, style: toLayerStyle(draft.layers) } : layer

/** Draft of a style edit (the map shows the last one that passed validation; dirty means there are unsaved changes) */
export interface StyleDraft {
    uid: string
    layers: KazaLayer[]
    dirty: boolean
    /** Saves the draft (same as "Save style" in the drawer). Failure is shown in the drawer and false is returned */
    save: () => Promise<boolean>
}

/**
 * Display of a saved layer: the saved style (or the initial style when missing; layerStyleOf) plus display-side highlights.
 * Polygon text is placed at points when the tile-server's point layer (`<source_layer>:label`) has all the columns the text uses (so labels are not cut at tile borders).
 * Otherwise (edits before saving, older layers) it is placed from the polygon as before.
 */
export const savedLayerSpecs = (layer: Layer, fallbackColor: string, highlight: HighlightColors | null, options?: DefaultLayerOptions): UserLayerSpec[] => {
    const kind = geomKind(layer.geom_type ?? "Geometry")
    const style = layerStyleOf(layer, fallbackColor, options)
    const specs = toUserLayerSpecs(style, layer.source_layer)
    const placed = CanUseLabelPoints(specs as Parameters<typeof CanUseLabelPoints>[0], layer.label_columns) ? SplitPolygonLabels(specs, LabelSourceLayerOf(layer.source_layer)) : specs
    return withHighlight(placed, kind, layer.source_layer, highlight, options)
}

/** Adds display-side highlights to the style layers (extruded polygons change color; highlights of flat polygons are not overlaid; see highlightExtrusions in default_layers.ts) */
export const withHighlight = (specs: UserLayerSpec[], kind: GeomKind, sourceLayer: string | undefined, highlight: HighlightColors | null, options?: DefaultLayerOptions): UserLayerSpec[] => {
    if (!highlight) { return specs }
    const extruded = specs.some(l => l.type === "fill-extrusion")
    return [...(extruded ? highlightExtrusions(specs, highlight) : specs), ...highlightLayers(kind, sourceLayer, highlight, { ...options, extruded })]
}

/**
 * Low-zoom layers. When every level has been built, returns the userLayer of each level (id is `<id>_overview<n>`) and the zoom at which the real data
 * (table or saved layer) starts to show. Returns null when a level is missing or could not be built (the real data is drawn at all zooms).
 * They are drawn as a heatmap (same as OverviewHeatmapOf in shared, which style export also uses):
 * weight is the log of the count, radius doubles with the grid width, the real data is overlaid from z9, and the heatmap fades out over z9 to z10.
 * styleMinzoom is the smallest minzoom of the real data's style: if it is at or above the maxzoom of an upper level, that level is not drawn, and if it falls in between, drawing starts there (StyleMinzoom).
 * No feature interaction (levels carry only counts; zoom in first). opacity is the overlay opacity (for the open map and overlaid items).
 */
export const overviewUserLayers = (
    id: string, levels: readonly TableOverviewLevel[] | null | undefined, color: string, opacity = 1, styleMinzoom = 0,
): { layers: UserLayer[], minzoom: number } | null => {
    if (!levels?.length || !levels.every(l => l.ready)) { return null }
    const heat = OverviewHeatmapOf(levels, color, { opacity, styleMinzoom })
    if (!heat) { return null }
    return {
        layers: heat.levels.map(({ level, source, layer }) => ({
            id: `${id}_overview${levels.indexOf(level as TableOverviewLevel)}`,
            source: { type: "vector", tiles: [kazamapTileUrl(level.tile_url)], ...source },
            layers: [{ id: "overview", ...layer }],
        })),
        minzoom: heat.realFrom,
    }
}

/** Smallest minzoom of a saved layer's style (highlights excluded); used as styleMinzoom of overviewUserLayers */
export const savedStyleMinzoom = (layer: Layer, fallbackColor: string): number => StyleMinzoom(savedLayerSpecs(layer, fallbackColor, null))

/** Shows the layers of a userLayer from the minzoom zoom (for the table layer when a low-zoom layer exists) */
export const fromZoom = (specs: readonly UserLayerSpec[], minzoom: number): UserLayerSpec[] =>
    specs.map(spec => ({ ...spec, minzoom: Math.max(spec.minzoom ?? 0, minzoom) }))

/** Current zoom of the map (for the style editor's zoom mode and the "z 12.4" display). While moving it updates at most once per frame */
export const useMapZoom = (map: maplibregl.Map | null): number | null => {
    const [zoom, setZoom] = useState<number | null>(null)
    useEffect(() => {
        if (!map) { return }
        let frame = 0
        const update = () => {
            if (frame) { return }
            frame = requestAnimationFrame(() => {
                frame = 0
                setZoom(map.getZoom())
            })
        }
        update()
        map.on("zoom", update)
        return () => {
            map.off("zoom", update)
            if (frame) { cancelAnimationFrame(frame) }
        }
    }, [map])
    return map ? zoom : null
}

/** Padding (px) when fitting the right map (preview.tsx), and the max zoom so a single point is not zoomed in too far (also used when fitting from a row of the item list in the map section; main/index.tsx) */
export const PREVIEW_FIT = { padding: 40, maxZoom: 15, duration: 400 } satisfies FitBoundsOptions

/**
 * Fits the map to an extent. The extent is an array of boxes (such as the API's extent) or a single box ([west, south, east, north]; west > east or east > 180 is read as crossing the antimeridian).
 * MapLibre's fitBounds projects west > east as is and fits to the opposite side, so the box is passed in the form of FitBoundsOf (east + 360 when crossing). Does nothing and returns false without an extent.
 */
export const FitMapTo = (map: maplibregl.Map | null | undefined, range: LonLatBoxes | readonly number[] | null | undefined, options?: FitBoundsOptions): boolean => {
    const boxes = !range?.length ? null : typeof range[0] === "number" ? SplitBBox(range as readonly number[]) : range as LonLatBoxes
    const f = FitBoundsOf(boxes)
    if (!map || !f) { return false }
    map.fitBounds([[f[0], f[1]], [f[2], f[3]]], { ...options, padding: controlPadding(map, options?.padding ?? 0) })
    return true
}

/**
 * Adds the size of the map's corner controls to the fit padding (the width of zoom controls at the top right to the right, the height of the attribution at the bottom right and the scale at the bottom left to the bottom),
 * so features at the edge are not hidden under controls. Padding given per side is kept as is. Not added when on a small map the padding would take most of it.
 */
const controlPadding = (map: maplibregl.Map, padding: NonNullable<FitBoundsOptions["padding"]>): FitBoundsOptions["padding"] => {
    if (typeof padding !== "number") { return padding }
    const container = map.getContainer()
    const size = (corner: string) => container.querySelector(`.maplibregl-ctrl-${corner}`)?.getBoundingClientRect() ?? { width: 0, height: 0 }
    const p = { top: padding, left: padding, right: padding + size("top-right").width, bottom: padding + Math.max(size("bottom-right").height, size("bottom-left").height) }
    return p.left + p.right < container.clientWidth * 0.6 && p.top + p.bottom < container.clientHeight * 0.6 ? p : padding
}

/** Outline of an extent box ([west, south, east, north] as one ring; when crossing, one box with east + 360, so it is not cut at the antimeridian). null when empty */
export const BoxesRing = (boxes: LonLatBoxes | null | undefined): [number, number][] | null => {
    const f = FitBoundsOf(boxes)
    if (!f) { return null }
    const [w, s, e, n] = f
    return [[w, s], [e, s], [e, n], [w, n], [w, s]]
}

const isPosition = (c: unknown): c is [number, number] => Array.isArray(c) && typeof c[0] === "number" && typeof c[1] === "number"
/** Vertices of nested coordinates in order (yields positions without creating calls) */
function* positionsIn(c: unknown): Generator<[number, number]> {
    if (isPosition(c)) { yield c; return }
    if (!Array.isArray(c)) { return }
    for (const x of c) {
        if (isPosition(x)) { yield x } else { yield* positionsIn(x) }
    }
}
/** Vertices of a GeoJSON geometry (GeometryCollection too) in order */
function* geometryPositions(g: unknown): Generator<[number, number]> {
    if (typeof g !== "object" || g === null) { return }
    const { coordinates, geometries } = g as { coordinates?: unknown, geometries?: unknown[] }
    yield* positionsIn(coordinates)
    for (const x of geometries ?? []) { yield* geometryPositions(x) }
}

/** Extent of GeoJSON geometries (the narrower longitude arc; two boxes when crossing the antimeridian). null when there are no vertices */
export const GeometriesBoxes = (geometries: Iterable<unknown>): LonLatBoxes | null =>
    BoxesOfPoints((function* () { for (const g of geometries) { yield* geometryPositions(g) } })())
