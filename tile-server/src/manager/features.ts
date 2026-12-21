import _ from "ansuko"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import Pbf from "pbf"
import { VectorTile, type VectorTileFeature, type VectorTileLayer } from "@mapbox/vector-tile"
import {
    featureFilter, latest, normalizePropertyExpression, type FeatureFilter, type FilterSpecification, type StylePropertySpecification,
} from "@maplibre/maplibre-gl-style-spec"
import { AnyObject } from "kazamap-shared/types"
import { TABLE_LAYER_RESERVED_COLUMNS } from "kazamap-shared/types/tables"
import { LayerError, toLayerError } from "./layer_sql"
import { GetTile, LABEL_LAYER_SUFFIX, ResolveRenderContext } from "./tile"
import { GetMapStyle } from "./map_style"
import { AssertMapAccess, AssertMapServable, KazamapTileLayerId } from "./raster"
import { ApplyTileGrantHeaders, TileAccess } from "./tile_token"

/**
 * Feature attributes API. Image tiles cannot show attributes on click, so posting a point returns the attributes of the features hit
 * (like WMS GetFeatureInfo). It reads cached MVTs (GetTile) and tests against them, so it adds no load on the database.
 *   point: GET /tiles/:layer_id/features?lng=&lat=&z=     GET /maps/:public_id/features?lng=&lat=&z=
 *   tile:  GET /tiles/:layer_id/:z/:x/:y/features         GET /maps/:public_id/:z/:x/:y/features (all features of the tile; for tools that cannot decode MVT)
 * The response is `{ features: [{ layer_id, properties, geometry, distance? }] }`. Maps list layers top first. Within a layer, the point form is nearest first
 * (inside a polygon first, ties by later drawn), and the tile form is in MVT order. properties are the MVT attributes without kazamap's internal columns
 * (the row key `__kazamap_key` etc.).
 * By default it follows the style's visibility (visibility, minzoom/maxzoom, filter): features not drawn in the image are not returned (`all=true` returns everything).
 * For the point form, the hit width is radius plus the drawn size (circle radius plus stroke, or half the line width; expressions are evaluated at that zoom and feature).
 */

const gunzipAsync = promisify(gunzip)

/**
 * Default and maximum hit width (screen pixels, based on a 256px tile). The maximum fits within the MVT buffer (1/16 of the width = 16px), so neighbouring tiles
 * need not be fetched. Adding the drawn size may exceed the maximum (the stroke of a large circle centred outside the buffer cannot be hit).
 */
const DEFAULT_RADIUS = 5
const MAX_RADIUS = 16
/** Latitude limit of the Web Mercator extent */
const MAX_LAT = 85.0511287798066
const EARTH_RADIUS = 6378137

export type DistanceUnit = "m" | "px"

export interface FeatureQueryOptions {
    /** Also return the geometry of the hit feature (GeoJSON, lon/lat), as clipped and simplified in the tile */
    geometry: boolean
    /** Point form only: return the distance from the point (-1 inside a polygon) */
    distance: DistanceUnit | null
    /** Return everything without applying the style's visibility (visibility, zoom, filter) */
    all: boolean
}

export interface FeaturePoint {
    lng: number
    lat: number
    /** Map zoom (fractions allowed; pixel widths are measured with it. The MVT is fetched from the tile at the floored zoom) */
    z: number
    radius: number
}

export interface FoundFeature {
    layer_id: string
    properties: Record<string, unknown>
    geometry: AnyObject | null
    distance?: number
}

const isTrue = (v: unknown): boolean => v === "true" || v === "1"

const numberParam = (query: AnyObject, name: string, min: number, max: number, fallback?: number): number => {
    const raw = query[name]
    if ((_.isNil(raw) || raw === "") && fallback !== undefined) { return fallback }
    const n = Number(raw)
    if (_.isNil(raw) || raw === "" || !Number.isFinite(n) || n < min || n > max) {
        throw new LayerError("invalid_parameter", 422, `${name} must be a number ${min}-${max}`)
    }
    return n
}

/** Reads `?geometry=true&distance=m|px&all=true` (distance=true means metres) */
export const ParseFeatureOptions = (query: AnyObject): FeatureQueryOptions => {
    const d = query.distance
    let distance: DistanceUnit | null = null
    if (isTrue(d) || d === "m") { distance = "m" } else if (d === "px") { distance = "px" } else if (!_.isNil(d) && d !== "" && d !== "false" && d !== "0") {
        throw new LayerError("invalid_parameter", 422, "distance must be true, m or px")
    }
    return { geometry: isTrue(query.geometry), distance, all: isTrue(query.all) }
}

const wrapLng = (lng: number): number => lng >= -180 && lng <= 180 ? lng : ((lng + 180) % 360 + 360) % 360 - 180

/** Reads `?lng=&lat=&z=&radius=` */
export const ParseFeaturePoint = (query: AnyObject): FeaturePoint => ({
    // Maps that repeat the world horizontally (MapLibre renderWorldCopies) can click beyond +-180, so wrap the longitude.
    lng: wrapLng(numberParam(query, "lng", -Number.MAX_VALUE, Number.MAX_VALUE)),
    lat: numberParam(query, "lat", -MAX_LAT, MAX_LAT),
    z: numberParam(query, "z", 0, 24),
    radius: numberParam(query, "radius", 0, MAX_RADIUS, DEFAULT_RADIUS),
})

interface TileCoord { z: number, x: number, y: number }

/** The tile containing the point (at the floored zoom) and the point's coordinates inside it (0 to 1, scaled to the MVT extent later) */
const locate = (p: FeaturePoint): { tile: TileCoord, fx: number, fy: number } => {
    const z = Math.floor(p.z)
    const n = 2 ** z
    const rad = p.lat * Math.PI / 180
    const wx = (p.lng + 180) / 360 * n
    const wy = (1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2 * n
    const x = Math.min(n - 1, Math.max(0, Math.floor(wx)))
    const y = Math.min(n - 1, Math.max(0, Math.floor(wy)))
    return { tile: { z, x, y }, fx: wx - x, fy: wy - y }
}

/**
 * Visibility check and drawn size. If any style layer draws the feature, returns the largest drawn size (screen pixels: circle radius plus stroke, or half the line width);
 * otherwise null. With all, visibility conditions are ignored (the size over all layers; 0 if nothing draws). A null function means there is no style
 * (everything is treated as drawn, size 0).
 */
type StyleMatcher = ((feature: VectorTileFeature, z: number, all: boolean) => number | null) | null

/** Drawn half-size in screen pixels. 0 except for circles and lines */
type DrawnSize = (feature: VectorTileFeature, z: number) => number

interface StyleLayerRef { hidden: boolean, minzoom?: number, maxzoom?: number, filter: FeatureFilter | null, size: DrawnSize | null }

const visibleAt = (ref: StyleLayerRef, z: number): boolean =>
    !ref.hidden && (ref.minzoom === undefined || z >= ref.minzoom) && (ref.maxzoom === undefined || z < ref.maxzoom)

const toFilterFeature = (feature: VectorTileFeature, needGeometry: boolean) => ({
    type: feature.type, properties: feature.properties, ...(needGeometry ? { geometry: feature.loadGeometry() } : {}),
})

const matcherOf = (refs: StyleLayerRef[]): StyleMatcher => (feature, z, all) => {
    let size: number | null = all ? 0 : null
    for (const ref of refs) {
        if (!all && !(visibleAt(ref, z) && (!ref.filter || ref.filter.filter({ zoom: z }, toFilterFeature(feature, ref.filter.needGeometry))))) { continue }
        size = Math.max(size ?? 0, ref.size ? ref.size(feature, z) : 0)
    }
    return size
}

/**
 * Turns a paint value (number, expression, legacy function) into a function evaluated at that zoom and feature. Falls back to the spec default; a value that cannot be evaluated is 0 (the worker does not draw it either).
 */
const paintNumber = (layer: AnyObject, name: string): DrawnSize => {
    const spec = (latest as AnyObject)[`paint_${layer.type}`]?.[name] as StylePropertySpecification | undefined
    if (!spec) { return () => 0 }
    try {
        const expr = normalizePropertyExpression(layer.paint?.[name] ?? spec.default, `layers[${layer.id}].paint.${name}`, spec)
        return (feature, z) => {
            try {
                const v = expr.evaluate({ zoom: z }, { type: feature.type, properties: feature.properties, id: feature.id } as never)
                return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
            } catch {
                return 0
            }
        }
    } catch {
        return () => 0
    }
}

/** Drawn size of a style layer: circle radius plus stroke, or half the line width (plus half the gap if line-gap-width is set). Otherwise null (0) */
const drawnSizeOf = (layer: AnyObject): DrawnSize | null => {
    if (layer.type === "circle") {
        const radius = paintNumber(layer, "circle-radius")
        const stroke = paintNumber(layer, "circle-stroke-width")
        return (feature, z) => radius(feature, z) + stroke(feature, z)
    }
    if (layer.type === "line") {
        const width = paintNumber(layer, "line-width")
        const gap = paintNumber(layer, "line-gap-width")
        return (feature, z) => {
            const g = gap(feature, z)
            return g > 0 ? g / 2 + width(feature, z) : width(feature, z) / 2
        }
    }
    return null
}

/**
 * Collects, per kazamap layer, the style layers that draw it (top-drawn first) from the style's layers.
 * A symbol layer drawing the label point of a polygon (`<layer_id>:label`) is attributed to the source polygon layer (so a label-only layer still lets the polygon be clicked).
 * Hidden layers (visibility: none) are kept too (`all=true` picks them up). idOf gives the kazamap layer a style layer draws (null if none).
 */
const styleLayerRefs = (style: AnyObject, idOf: (layer: AnyObject) => string | null): Map<string, StyleLayerRef[]> => {
    const refs = new Map<string, StyleLayerRef[]>()
    const layers: AnyObject[] = Array.isArray(style.layers) ? style.layers : []
    for (const layer of [...layers].reverse()) {
        const id = idOf(layer)
        if (!id) { continue }
        let filter: FeatureFilter | null = null
        if (!_.isNil(layer.filter)) {
            try {
                filter = featureFilter(layer.filter as FilterSpecification, `layers[${layer.id}].filter`)
            } catch (e) {
                // A filter that cannot be drawn (the worker does not draw it either): treat the layer as drawing nothing
                console.warn("[FEATURES]", "invalid filter", layer.id, (e as Error)?.message)
                continue
            }
        }
        const list = refs.get(id) ?? []
        list.push({ hidden: layer.layout?.visibility === "none", minzoom: layer.minzoom, maxzoom: layer.maxzoom, filter, size: drawnSizeOf(layer) })
        refs.set(id, list)
    }
    return refs
}

const baseLayerId = (sourceLayer: unknown): string | null =>
    typeof sourceLayer === "string" ? (sourceLayer.endsWith(LABEL_LAYER_SUFFIX) ? sourceLayer.slice(0, -LABEL_LAYER_SUFFIX.length) : sourceLayer) : null

// ---- Hit testing (measured in MVT extent coordinates) ----

type Pt = { x: number, y: number }

const segmentDistance = (p: Pt, a: Pt, b: Pt): number => {
    const dx = b.x - a.x
    const dy = b.y - a.y
    const len2 = dx * dx + dy * dy
    const t = len2 === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2))
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}

const lineDistance = (p: Pt, line: Pt[]): number => {
    if (line.length === 1) { return Math.hypot(p.x - line[0].x, p.y - line[0].y) }
    let min = Infinity
    for (let i = 1; i < line.length; i++) { min = Math.min(min, segmentDistance(p, line[i - 1], line[i])) }
    return min
}

/** Whether the point is inside the polygon (even-odd over all rings, so holes and multipolygons work too) */
const insideRings = (p: Pt, rings: Pt[][]): boolean => {
    let inside = false
    for (const ring of rings) {
        for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
            const a = ring[i]
            const b = ring[j]
            if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) { inside = !inside }
        }
    }
    return inside
}

/** Distance from the point to the feature (in extent units). -1 inside a polygon */
const featureDistance = (feature: VectorTileFeature, p: Pt): number => {
    const geom = feature.loadGeometry()
    if (feature.type === 3 && insideRings(p, geom)) { return -1 }
    // Do not spread into Math.min(...): a shape with many vertices would hit the argument count limit
    let min = Infinity
    for (const part of geom) {
        if (feature.type === 1) {
            for (const q of part) { min = Math.min(min, Math.hypot(p.x - q.x, p.y - q.y)) }
        } else {
            min = Math.min(min, lineDistance(p, part))
        }
    }
    return min
}

// ---- Reading the MVT ----

/** Decodes the cached MVT of a kazamap layer (via GetTile). Null for a tile with no row. Also returns the response Cache-Control */
const loadLayerTile = async (
    layerId: string, tile: TileCoord, filters: AnyObject, v: unknown, access: TileAccess,
): Promise<{ layer: VectorTileLayer | null, cacheControl?: string }> => {
    const result = await GetTile(layerId, tile.z, tile.x, tile.y, filters, v, access)
    const cacheControl = result.headers["Cache-Control"]
    if (!result.buffer || result.buffer.length === 0) { return { layer: null, cacheControl } }
    const vt = new VectorTile(new Pbf(await gunzipAsync(result.buffer)))
    return { layer: vt.layers[layerId] ?? null, cacheControl }
}

/** Picks features from one layer's tile. Without point, all tile features (MVT order); with it, the hits nearest first (inside a polygon first, ties by drawn-on-top) */
const pickFeatures = (
    layerId: string, layer: VectorTileLayer, tile: TileCoord, matcher: StyleMatcher, opts: FeatureQueryOptions,
    point: (FeaturePoint & { fx: number, fy: number }) | null,
): FoundFeature[] => {
    const found: { feature: FoundFeature, d: number }[] = []
    const extent = layer.extent
    // How many extent units one screen pixel is (a fractional zoom draws the tile larger)
    const unitsPerPx = point ? extent / (256 * 2 ** (point.z - tile.z)) : 0
    const p = point ? { x: point.fx * extent, y: point.fy * extent } : null
    const zoom = point ? point.z : tile.z
    for (let i = 0; i < layer.length; i++) {
        const feature = layer.feature(i)
        const drawn = matcher ? matcher(feature, zoom, opts.all) : 0
        if (drawn === null) { continue }
        let distance: number | undefined
        let d = 0
        if (p && point) {
            d = featureDistance(feature, p)
            if (d > (point.radius + drawn) * unitsPerPx) { continue }
            if (opts.distance === "px") {
                distance = d < 0 ? -1 : d / unitsPerPx
            } else if (opts.distance === "m") {
                // Ground length of one extent unit (Mercator length scaled by latitude)
                distance = d < 0 ? -1 : d * (2 * Math.PI * EARTH_RADIUS / 2 ** tile.z / extent) * Math.cos(point.lat * Math.PI / 180)
            }
        }
        found.push({
            d,
            feature: {
                layer_id: layerId,
                properties: _.omit(feature.properties, TABLE_LAYER_RESERVED_COLUMNS as string[]),
                geometry: opts.geometry ? (feature.toGeoJSON(tile.x, tile.y, tile.z).geometry as unknown as AnyObject) : null,
                ...(distance !== undefined ? { distance: Math.round(distance * 100) / 100 } : {}),
            },
        })
    }
    // Later drawn is on top (reverse, then stable sort)
    return point ? found.reverse().sort((a, b) => a.d - b.d).map(f => f.feature) : found.map(f => f.feature)
}

export interface FeaturesResult {
    features: FoundFeature[]
    /** Response Cache-Control (same as the layer's MVT; immutable if `?v=` is the current cache_buster) */
    cacheControl: string
}

const SHORT_CACHE = "public, max-age=60, must-revalidate"

/**
 * Layer attributes (`GET /tiles/:layer_id/features`, `/tiles/:layer_id/:z/:x/:y/features`). filters are the dynamic filters (with `q_` stripped, as for tiles).
 * Visibility follows the layer's style (map_configs.style); a layer without a style is treated as fully drawn. GetTile does not return layers in strict mode
 * for roles that may not be served.
 */
export const GetLayerFeatures = async (
    layerId: string, target: FeaturePoint | TileCoord, opts: FeatureQueryOptions, filters: AnyObject, v: unknown, access: TileAccess,
): Promise<FeaturesResult> => {
    try {
        const ctx = await ResolveRenderContext(layerId, filters)
        const style = _.isObject(ctx.style) ? ctx.style as AnyObject : null
        const refs = style ? styleLayerRefs(style, layer => baseLayerId(layer["source-layer"]) === layerId ? layerId : null).get(layerId) ?? [] : null
        const matcher = refs ? matcherOf(refs) : null
        const { tile, point } = resolveTarget(target)
        // Authorization is checked by GetTile, and so is Cache-Control, which it adjusts for the kind of authorization
        const { layer, cacheControl } = await loadLayerTile(layerId, tile, filters, v, access)
        return { features: layer ? pickFeatures(layerId, layer, tile, matcher, opts, point) : [], cacheControl: cacheControl ?? SHORT_CACHE }
    } catch (e) {
        throw await toLayerError(e)
    }
}

const isPoint = (t: FeaturePoint | TileCoord): t is FeaturePoint => "lng" in t

const resolveTarget = (target: FeaturePoint | TileCoord): { tile: TileCoord, point: (FeaturePoint & { fx: number, fy: number }) | null } => {
    if (!isPoint(target)) { return { tile: target, point: null } }
    const { tile, fx, fy } = locate(target)
    return { tile, point: { ...target, fx, fy } }
}

/**
 * Map attributes (`GET /maps/:public_id/features`, `/maps/:public_id/:z/:x/:y/features`). Tests the kazamap layers the map's style (map_styles) draws,
 * top-drawn first. In strict mode, if any layer is one the role may not be served, the whole map is not returned (same as the image).
 * Deleted layers are skipped. A map's content changes with the data of its layers, so the cache is short.
 */
export const GetMapFeatures = async (publicId: string, target: FeaturePoint | TileCoord, opts: FeatureQueryOptions, access: TileAccess): Promise<FeaturesResult> => {
    try {
        const row = await GetMapStyle(publicId)
        if (!row) { throw new LayerError("no_style", 404, `map "${publicId}" has no style`) }
        await AssertMapServable(row.map_uid, row.layer_ids)
        // Authorization is the same as for the map image (the key is map:<public_id>; a private layer in the map requires authorization). Once passed, the inner layers
        // are fetched with the map's authorization (same as an admin key), and only for the layers placed in the map (layer_ids as seen by MapVisibility).
        const grant = await AssertMapAccess(row, access)
        const granted: TileAccess = { admin: true, token: null, tokenInQuery: false, internal: null }
        const sources: AnyObject = row.style.sources ?? {}
        const sourceLayerId = (name: unknown): string | null => {
            const tiles = typeof name === "string" ? sources[name]?.tiles : null
            return Array.isArray(tiles) && typeof tiles[0] === "string" ? KazamapTileLayerId(tiles[0]) : null
        }
        // The kazamap layer a style layer draws: its source points to a kazamap layer and source-layer is that layer (or its label point)
        const refs = styleLayerRefs(row.style, layer => {
            const id = sourceLayerId(layer.source)
            return id && baseLayerId(layer["source-layer"]) === id && row.layer_ids.includes(id) ? id : null
        })
        const { tile, point } = resolveTarget(target)
        const parts = await Promise.all([...refs.entries()].map(async ([layerId, list]) => {
            try {
                const { layer } = await loadLayerTile(layerId, tile, {}, undefined, granted)
                return layer ? pickFeatures(layerId, layer, tile, matcherOf(list), opts, point) : []
            } catch (e) {
                if (e instanceof LayerError && e.reason === "not_found") { return [] }
                throw e
            }
        }))
        return { features: parts.flat(), cacheControl: ApplyTileGrantHeaders({ "Cache-Control": SHORT_CACHE }, grant)["Cache-Control"] }
    } catch (e) {
        throw await toLayerError(e)
    }
}
