import { createHash } from "node:crypto"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { ContentHash } from "./content_hash"
import { AssertServableRole, LayerError, toLayerError } from "./layer_sql"
import { EMPTY_RASTER_MARK_SUFFIX, GetCachedTile, PutCachedTile, TileCacheKey, TileCachePurgeMark } from "./local_cache"
import { TouchLayer } from "./layer_access"
import { TenantUrlPrefix } from "./servers"
import { TenantCacheScopedKey } from "./tenant_scope"
import { RewriteStyleAssets } from "./render_assets"
import { ResolveRenderContext, TILE_FILTER_QUERY_PREFIX, TILE_NO_STORE_QUERY, TileRenderContext } from "./tile"
import { GetMapStyle, MapCacheId, type MapStyleRow } from "./map_style"
import { LRUCache } from "lru-cache"
import { GetSqlMode } from "kazamap-shared/helpers/db"
import type { LayerVisibility } from "kazamap-shared/types"
import { TileTokenMapSubject } from "kazamap-shared/helpers/tile_token"
import { AssertTileAccess, InternalPasser, TILE_INTERNAL_PASS_QUERY, TileAccess, TileGrant } from "./tile_token"

/**
 * Raster tiles (`GET /tiles/:layer_id/:z/:x/:y[@2x].png|webp`, and per map `GET /maps/:map_uid/...`).
 * Drawing is done by a separate process, kazamap-render (MapLibre Native, in a separate Ubuntu 24.04 image). tile-server passes the style and puts the drawn image
 * into the same multi-level cache as MVT (LocalFS, memory). The worker fetches MVT from tile-server's `.pbf` (sharing the same cache and in-flight deduplication).
 * Without RENDER_URL no rasters are served (tile-server also runs alone with MVT only).
 */

export const RASTER_FORMATS = ["png", "webp"] as const
export type RasterFormat = typeof RASTER_FORMATS[number]

/** Upper limit of the resolution (`@2x` etc.). Keep in step with the worker's MAX_RATIO */
const MAX_RATIO = 4

export interface RasterVariant {
    format: RasterFormat
    /** 1 means `@1x` (256px) */
    ratio: number
    /** Number of colours for colour reduction (PNG only; 2 to 256). null means full colour */
    colors: number | null
}

/** Query for the colour count (`?colors=64`). It does not clash with dynamic filters, which carry the `q_` prefix */
export const RASTER_COLORS_QUERY = "colors"

const contentTypes: Record<RasterFormat, string> = { png: "image/png", webp: "image/webp" }

export const RasterContentType = (format: RasterFormat): string => contentTypes[format]

/** Reads `@2x` from the `y` segment (same form as Leaflet's `{r}`). 1 if absent; null if out of range */
export const ParseRasterRatio = (suffix: string | undefined): number | null => {
    if (!suffix) { return 1 }
    const m = /^@([1-9])x$/.exec(suffix)
    const ratio = m ? Number(m[1]) : NaN
    return ratio >= 1 && ratio <= MAX_RATIO ? ratio : null
}

/** Reads `?colors=`. null if absent (full colour). WebP is lossless only, so it is not reduced. undefined (an error) if out of range */
export const ParseRasterColors = (format: RasterFormat, value: unknown): number | null | undefined => {
    if (_.isNil(value) || value === "") { return null }
    const n = Number(value)
    if (!Number.isInteger(n) || n < 2 || n > 256) { return undefined }
    return format === "png" ? n : null
}

/** Marker of resolution and colour count (`@2x`, `-c64`; used in cache file names, the version location of an external destination and the latest name) */
export const RasterVariantSuffix = (v: RasterVariant): string => `${v.ratio > 1 ? `@${v.ratio}x` : ""}${v.colors ? `-c${v.colors}` : ""}`

/**
 * Reads the raster form of a seed or automatic seed body (`{ format, ratio, colors }`). null (MVT) if format is absent or pbf. 422 if invalid.
 * Colour reduction is PNG only (for WebP it is silently dropped, as in ParseRasterColors).
 */
export const ParseRasterVariant = (input: { format?: unknown, ratio?: unknown, colors?: unknown }, where = ""): RasterVariant | null => {
    const format = input.format
    if (_.isNil(format) || format === "pbf") {
        if (!_.isNil(input.ratio) || !_.isNil(input.colors)) { throw new LayerError("invalid_parameter", 422, `${where}ratio and colors are for raster formats (png, webp)`) }
        return null
    }
    if (!RASTER_FORMATS.includes(format as RasterFormat)) { throw new LayerError("invalid_parameter", 422, `${where}format must be one of pbf, ${RASTER_FORMATS.join(", ")}`) }
    const ratio = _.isNil(input.ratio) ? 1 : input.ratio
    if (!Number.isInteger(ratio) || (ratio as number) < 1 || (ratio as number) > MAX_RATIO) { throw new LayerError("invalid_parameter", 422, `${where}ratio must be an integer 1-${MAX_RATIO}`) }
    const colors = ParseRasterColors(format as RasterFormat, input.colors)
    if (colors === undefined) { throw new LayerError("invalid_parameter", 422, `${where}colors must be an integer 2-256`) }
    return { format: format as RasterFormat, ratio: ratio as number, colors }
}

const renderUrl = (): string | null => process.env.RENDER_URL?.replace(/\/+$/, "") || null
/** tile-server as seen from the worker (where it fetches MVT; the service name in compose) */
const tileBaseUrl = (): string => (process.env.RENDER_TILE_BASE_URL || `http://tile:${process.env.TILE_PORT || 3030}`).replace(/\/+$/, "")

export const RasterEnabled = (): boolean => !!renderUrl()

/** Suffix of the cache file name (TileCacheKey.variant in local_cache.ts). A changed style changes the key */
const variantName = (v: RasterVariant, styleHash: string): string => `${RasterVariantSuffix(v)}-s${styleHash}.${v.format}`

/** URL of a kazamap layer's MVT (relative or absolute, with the tenant's `/v1/<tenant>`). Takes the layer ID before `{z}/{x}/{y}.pbf` */
const KAZAMAP_TILE_URL = /^(?:[a-z]+:\/\/[^/]+)?(?:\/v1\/[^/]+)?\/tiles\/([^/?#]+)\/\{z\}\/\{x\}\/\{y\}\.pbf(?:\?[^#]*)?$/

/** If a source's tiles URL is a kazamap layer's MVT, that layer ID (the attributes API uses it to find the layers a map's style draws; see features.ts) */
export const KazamapTileLayerId = (url: string): string | null => {
    const m = KAZAMAP_TILE_URL.exec(url)
    return m ? decodeURIComponent(m[1]) : null
}

/**
 * Builds the style passed to the worker. Rewrites the `tiles` of sources that point to kazamap layers to inner URLs the worker can reach.
 * The source of the layer being drawn (layerId) gets the dynamic filter query (so it reads MVT built with the same values; maps add none = null). Fonts and sprites are
 * rewritten to tile-server's endpoints (fetched and held locally; see render_assets.ts). External sources are left as is.
 * With passer (the authorization gate applies), an internal marker (`?ti=`) is added to kazamap .pbf URLs (so the worker can read private layers too).
 */
const workerStyle = (style: AnyObject, layerId: string | null, filterQuery: string, noStore = false, passer: InternalPasser | null = null): AnyObject => {
    const base = `${tileBaseUrl()}${TenantUrlPrefix()}`
    const sources = _.mapValues(style.sources ?? {}, (source: AnyObject) => {
        if (!Array.isArray(source?.tiles)) { return source }
        const tiles = source.tiles.map((url: unknown) => {
            const m = typeof url === "string" ? KAZAMAP_TILE_URL.exec(url) : null
            if (!m) { return url }
            const id = decodeURIComponent(m[1])
            const query = [
                id === layerId ? filterQuery.replace(/^\?/, "") : "",
                noStore ? `${TILE_NO_STORE_QUERY}=1` : "",
                passer ? `${TILE_INTERNAL_PASS_QUERY}=${passer.passOf(id)}` : "",
            ].filter(Boolean).join("&")
            return `${base}/tiles/${encodeURIComponent(id)}/{z}/{x}/{y}.pbf${query ? `?${query}` : ""}`
        })
        return { ...source, tiles }
    })
    return RewriteStyleAssets({ ...style, sources }, base)
}

/** Dynamic filters added to the MVT URL the worker fetches (only the ones that applied; `q_` re-added). Keys are ordered so the URL is stable */
const filterQueryOf = (applied: AnyObject): string => {
    const entries = Object.entries(applied ?? {}).filter(([, v]) => !_.isNil(v)).sort(([a], [b]) => a.localeCompare(b))
    if (entries.length === 0) { return "" }
    const params = new URLSearchParams()
    for (const [k, v] of entries) {
        for (const one of Array.isArray(v) ? v : [v]) { params.append(`${TILE_FILTER_QUERY_PREFIX}${k}`, String(one)) }
    }
    return `?${params.toString()}`
}

/** The drawn image. empty means every pixel is transparent (the worker's `X-Render-Empty`; seeds to external destinations do not store it) */
interface Rendered {
    buffer: Buffer
    empty: boolean
}

const requestRender = async (body: AnyObject): Promise<Rendered> => {
    const url = renderUrl()
    if (!url) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
    // No default timeout on drawing (tiles are always rendered)
    const res = await fetch(`${url}/render`, { method: "POST", headers: { "Content-Type": "application/json" }, body: _.jsonStringify(body) })
    if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new LayerError("render_failed", 502, `render worker returned ${res.status}: ${text.slice(0, 500)}`)
    }
    return { buffer: Buffer.from(await res.arrayBuffer()), empty: res.headers.get("x-render-empty") === "1" }
}

// Draws of the same tile and variant are merged into one (same idea as in-flight in tile.ts. MVT fetches go through the worker's `.pbf`, so they are shared there too)
const inFlight = new Map<string, Promise<Buffer>>()

/**
 * What is drawn (a layer or a map). Shared by serving and seeding. cacheId and paramHash are the cache location (TileCacheKey in local_cache.ts),
 * styleHash is the style's hash (part of the cache key and of the version location of an external destination), styleKey is the key the worker reuses a renderer under.
 */
export interface RasterTarget {
    cacheId: string
    paramHash: string
    cacheBuster: string
    styleHash: string
    styleKey: string
    /**
     * Style passed to the worker. With noStore the worker does not put the `.pbf` it reads into the cache (seeds to external destinations).
     * passer is the internal marker.
     */
    workerStyle: (noStore: boolean, passer: InternalPasser | null) => AnyObject
}

const renderOnce = async (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant, noStore = false): Promise<Rendered> => {
    const passer = await InternalPasser()
    // The style has different URLs, so the worker's renderer must differ too (when the marker's expiry changes, URLs change; the worker reuses a style per style_key)
    const styleKey = `${target.styleKey}${noStore ? ":nostore" : ""}${passer ? `:p${passer.exp}` : ""}`
    return requestRender({
        style_key: TenantCacheScopedKey(styleKey),
        style: target.workerStyle(noStore, passer),
        z, x, y,
        ratio: variant.ratio, format: variant.format, colors: variant.colors,
    })
}

/**
 * Mark for a fully transparent image (decides whether a raster PMTiles includes an image taken from LocalFS). The image's hash is stored at the same key with `.empty` appended.
 * The mark only applies when it matches the image hash (so if a direct layer's image at the same key is redrawn and is no longer transparent, it is not dropped by mistake).
 * If the mark was evicted (LRU) or the image predates marks, it is "unknown" and the image is included.
 */
const emptyMarkKeyOf = (key: TileCacheKey): TileCacheKey => ({ ...key, variant: `${key.variant}${EMPTY_RASTER_MARK_SUFFIX}` })
const imageHashOf = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex")

/** Draws and stores in the cache (also the mark if fully transparent) */
const renderAndCache = async (key: TileCacheKey, target: RasterTarget, variant: RasterVariant): Promise<Buffer> => {
    const purgeMark = TileCachePurgeMark(key.layerId)
    const { buffer, empty } = await renderOnce(target, key.z, key.x, key.y, variant)
    await _.swallow(() => PutCachedTile(key, buffer, purgeMark))
    if (empty) { await _.swallow(() => PutCachedTile(emptyMarkKeyOf(key), Buffer.from(imageHashOf(buffer)), purgeMark)) }
    return buffer
}

const cacheKeyOf = (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant): TileCacheKey =>
    ({ layerId: target.cacheId, paramHash: target.paramHash, z, x, y, variant: variantName(variant, target.styleHash) })

/** Draws if not cached (the same tile and variant are merged into one). For serving and for seeds to LocalFS */
const cachedOrRender = async (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant): Promise<RasterTileResult> => {
    const key = cacheKeyOf(target, z, x, y, variant)
    const meta = { cacheBuster: target.cacheBuster, paramHash: target.paramHash, variant: key.variant! }
    const cached = await _.swallow(() => GetCachedTile(key))
    if (cached) { return { buffer: cached, fromCache: true, ...meta } }
    const flightKey = TenantCacheScopedKey(`${key.layerId}:${key.paramHash}:${key.z}:${key.x}:${key.y}:${key.variant}`)
    let flight = inFlight.get(flightKey)
    if (!flight) {
        flight = renderAndCache(key, target, variant)
        inFlight.set(flightKey, flight)
        flight.finally(() => { if (inFlight.get(flightKey) === flight) { inFlight.delete(flightKey) } }).catch(() => {})
    }
    return { buffer: await flight, fromCache: false, ...meta }
}

/** Seed to LocalFS: bakes under the same key as serving (nothing is baked if it exists) */
export const SeedRasterTile = async (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant): Promise<{ fromCache: boolean }> =>
    ({ fromCache: (await cachedOrRender(target, z, x, y, variant)).fromCache })

/** Seed to an external destination: draws without going through LocalFS (the caller does not store it if empty). The worker is also kept from putting the `.pbf` it reads into LocalFS */
export const RenderRasterTileOnce = (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant): Promise<Rendered> =>
    renderOnce(target, z, x, y, variant, true)

/**
 * One tile of a raster PMTiles: uses an image of the same variant from LocalFS if it exists, otherwise only draws without storing (same as RenderRasterTileOnce).
 * For an image taken from LocalFS, it is empty if the transparency mark (renderAndCache) matches the image (dropped as when drawn).
 */
export const ExportRasterTile = async (target: RasterTarget, z: number, x: number, y: number, variant: RasterVariant): Promise<Rendered & { fromCache: boolean }> => {
    const key = cacheKeyOf(target, z, x, y, variant)
    const cached = await _.swallow(() => GetCachedTile(key))
    if (cached) {
        const mark = await _.swallow(() => GetCachedTile(emptyMarkKeyOf(key)))
        return { buffer: cached, empty: !!mark && mark.toString() === imageHashOf(cached), fromCache: true }
    }
    return { ...await renderOnce(target, z, x, y, variant, true), fromCache: false }
}

export interface RasterTileResult {
    buffer: Buffer
    cacheBuster: string
    paramHash: string
    /** Suffix of the cache file name (style hash, resolution, colour count, format). Part of the ETag (so a changed style never gets a 304 for an old image) */
    variant: string
    fromCache: boolean
    /** Result of the authorization applied when serving (changes the cache headers). Absent for seeds */
    grant?: TileGrant
}

/** Hash of the style (part of the cache key and of the version location of an external destination) */
const styleHashOf = (style: AnyObject): string => ContentHash(style).slice(0, 12)

/**
 * What a layer is drawn with. The style is passed by the api when the layer is saved. Without it nothing can be drawn (no_style).
 * The worker reuses a renderer per style_key. Different dynamic filters mean different source URLs, so param_hash is included too.
 */
export const LayerRasterTarget = (ctx: TileRenderContext): RasterTarget => {
    if (!_.isObject(ctx.style) || !_.isObject((ctx.style as AnyObject).sources)) {
        throw new LayerError("no_style", 404, `layer "${ctx.layerId}" has no style for raster tiles`)
    }
    const style = ctx.style as AnyObject
    const styleHash = styleHashOf(style)
    return {
        cacheId: ctx.layerId, paramHash: ctx.paramHash, cacheBuster: ctx.cacheBuster, styleHash,
        styleKey: `${ctx.layerId}:${styleHash}:${ctx.paramHash}`,
        workerStyle: (noStore, passer) => workerStyle(style, ctx.layerId, filterQueryOf(ctx.appliedFilters), noStore, passer),
    }
}

/** What a map is drawn with. The cache lives under `~map~<map uid>`, in `m<cache_buster>` (bumped when the map is saved), per style hash and variant */
export const MapRasterTarget = (row: MapStyleRow): RasterTarget => {
    const styleHash = styleHashOf(row.style)
    const cacheId = MapCacheId(row.map_uid)
    return {
        cacheId, paramHash: `m${row.cache_buster}`, cacheBuster: row.cache_buster, styleHash,
        styleKey: `${cacheId}:${styleHash}`,
        workerStyle: (noStore, passer) => workerStyle(row.style, null, "", noStore, passer),
    }
}

/**
 * Implementation of `GET /tiles/:layer_id/:z/:x/:y[@2x].png|webp`. filters are the dynamic filters (with `q_` stripped, as for GetTile in tile.ts).
 * access is the authorization the request carried (same as GetTile in tile.ts).
 */
export const GetRasterTile = async (
    layerId: string, z: number, x: number, y: number, variant: RasterVariant, filters: AnyObject, access: TileAccess,
): Promise<RasterTileResult> => {
    try {
        if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
        const ctx = await ResolveRenderContext(layerId, filters)
        // A layer that the role may not be served in strict mode is not returned even if cached (same as RenderTile in tile.ts)
        AssertServableRole(ctx.source.pgRole)
        const grant = await AssertTileAccess(layerId, ctx.visibility, access)
        TouchLayer(layerId)
        return { ...await cachedOrRender(LayerRasterTarget(ctx), z, x, y, variant), grant }
    } catch (e) {
        throw await toLayerError(e)
    }
}

// Per-map check results (10 seconds, same length as map_styles' style). The key is the map uid and its placed layers (re-fetched if the layers change)
const servableMemo = new LRUCache<string, true>({ max: 1000, ttl: 10 * 1000 })

/**
 * In strict mode, if any layer placed in the map is one the role may not be served, the whole map is not returned (so no image with missing parts remains).
 * Deleted layers (not_found) are skipped (only their MVT is missing; other layers can still be drawn). Not checked in simple mode.
 */
export const AssertMapServable = async (mapUid: string, layerIds: readonly string[]): Promise<void> => {
    if (GetSqlMode() !== "strict") { return }
    const key = TenantCacheScopedKey(`${mapUid}:${layerIds.join(",")}`)
    if (servableMemo.has(key)) { return }
    for (const id of layerIds) {
        let pgRole: string | null
        try {
            pgRole = (await ResolveRenderContext(id, {})).source.pgRole
        } catch (e) {
            if (e instanceof LayerError && e.reason === "not_found") { continue }
            throw e
        }
        AssertServableRole(pgRole)
    }
    servableMemo.set(key, true)
}

// Per-map public/private results (same 10 seconds and same key as the AssertMapServable check)
const visibilityMemo = new LRUCache<string, LayerVisibility>({ max: 1000, ttl: 10 * 1000 })

/**
 * Whether a map is public or private: private if any placed layer is not public. Deleted layers (not_found) are skipped
 * (as in AssertMapServable; they are not drawn, so they are not visible). Looked up only when the gate applies (passed to AssertTileAccess as a function).
 */
export const MapVisibility = async (mapUid: string, layerIds: readonly string[]): Promise<LayerVisibility> => {
    const key = TenantCacheScopedKey(`${mapUid}:${layerIds.join(",")}`)
    const memo = visibilityMemo.get(key)
    if (memo) { return memo }
    let visibility: LayerVisibility = "public"
    for (const id of layerIds) {
        try {
            if ((await ResolveRenderContext(id, {})).visibility !== "public") { visibility = "private"; break }
        } catch (e) {
            if (e instanceof LayerError && e.reason === "not_found") { continue }
            throw e
        }
    }
    visibilityMemo.set(key, visibility)
    return visibility
}

/** Whether the map image may be served (l is `map:<public_id>`; public/private comes from MapVisibility) */
export const AssertMapAccess = (row: MapStyleRow, access: TileAccess): Promise<TileGrant> =>
    AssertTileAccess(TileTokenMapSubject(row.public_id), () => MapVisibility(row.map_uid, row.layer_ids), access)

/**
 * Implementation of `GET /maps/:public_id/:z/:x/:y[@2x].png|webp`. public_id is the id in the image URL (by default different from the map's uid).
 * The style is what the api passed when the map was saved (map_styles). Dynamic filters are not used. access is the authorization the request carried.
 */
export const GetMapRasterTile = async (publicId: string, z: number, x: number, y: number, variant: RasterVariant, access: TileAccess): Promise<RasterTileResult> => {
    try {
        if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
        const row = await GetMapStyle(publicId)
        if (!row) { throw new LayerError("no_style", 404, `map "${publicId}" has no style for raster tiles`) }
        await AssertMapServable(row.map_uid, row.layer_ids)
        const grant = await AssertMapAccess(row, access)
        return { ...await cachedOrRender(MapRasterTarget(row), z, x, y, variant), grant }
    } catch (e) {
        throw await toLayerError(e)
    }
}
