import _ from "ansuko"
import { Request } from "express"
import { promisify } from "node:util"
import { gunzip } from "node:zlib"
import { ResponseApiError, ResponseData, ResponseStatusCode } from "@src/manager/api_gateway"
import { ServiceDef } from "@src/router"
import { GetTile, TILE_CLIENT_CLOSED, TILE_FILTER_QUERY_PREFIX, TILE_NO_STORE_QUERY, TileCacheHeaders } from "@src/manager/tile"
import { LAYER_ID_PATTERN } from "@src/manager/layer"
import { LayerError } from "@src/manager/layer_sql"
import {
    GetRasterTile, ParseRasterColors, ParseRasterRatio, RASTER_COLORS_QUERY, RASTER_FORMATS, RasterContentType, RasterFormat, RasterTileResult, RasterVariant,
} from "@src/manager/raster"
import { AnyObject } from "kazamap-shared/types"
import { TILE_TOKEN_PREFIX } from "kazamap-shared/helpers/tile_token"
import { ApplyTileGrantHeaders, TILE_INTERNAL_PASS_QUERY, TILE_TOKEN_QUERY, TileAccess } from "@src/manager/tile_token"
import { BearerOf } from "@src/gateway/auth"
import type { RequestEvent } from "@src/app"
import { FeaturesResult, GetLayerFeatures, ParseFeatureOptions, ParseFeaturePoint } from "@src/manager/features"

export interface ParsedTilePath {
    layerId: string
    z: number
    x: number
    y: number
    ext: string
    /** The `@2x` of `{y}@2x.png` (rasters only) */
    scale?: string
}

/**
 * Splits `params.path = [layer_id, z, x, "y.ext"]` from the router (`GET /tiles/:layer_id/:z/:x/:y.pbf`).
 * It is the fallback through `enableSubPath`, so all four segments are left unconsumed.
 */
export const ParseTilePath = (path: string[] | undefined): ParsedTilePath | null => {
    const [layerId, zStr, xStr, yExt] = path ?? []
    if (!layerId || !zStr || !xStr || !yExt) { return null }
    // SECURITY (tenant isolation): only the shape the create endpoint accepts. Otherwise a row like `@city-a:...` in the default tenant's DB
    // would make in-flight tile keys and prefetch jobIds look like a tenant's
    if (!LAYER_ID_PATTERN.test(layerId)) { return null }

    const dot = yExt.lastIndexOf(".")
    if (dot < 0) { return null }
    const ext = yExt.slice(dot + 1)
    const at = yExt.indexOf("@")
    const yStr = yExt.slice(0, at >= 0 && at < dot ? at : dot)
    const scale = at >= 0 && at < dot ? yExt.slice(at, dot) : undefined

    const z = Number(zStr)
    const x = Number(xStr)
    const y = Number(yStr)
    if (![z, x, y].every(n => Number.isInteger(n))) { return null }

    return { layerId, z, x, y, ext, scale }
}

export interface TileQuery {
    /** `?v=` (cache_buster) */
    v: unknown
    /** `?colors=` (raster color reduction) */
    colors: unknown
    /** Dynamic filters (`?q_xxx=` without the `q_`) */
    filters: AnyObject
    /** `?no_store=1` (not cached; added by the worker when seeding rasters to an external destination) */
    noStore: boolean
}

/**
 * SECURITY (SQL): splits the query. Dynamic filters are only those with `q_`; names without `q_` are reserved by kazamap (`v`, `colors`).
 * Other parameters are dropped here. Dynamic filters not in params_schema are dropped when applied (buildDynamicFilters in tile.ts),
 * so prefetch jobs and the raster worker only get the applied ones
 */
export const SplitTileQuery = (query: AnyObject | undefined): TileQuery => {
    const filters: AnyObject = {}
    for (const [k, value] of Object.entries(query ?? {})) {
        if (k.startsWith(TILE_FILTER_QUERY_PREFIX) && k.length > TILE_FILTER_QUERY_PREFIX.length) {
            filters[k.slice(TILE_FILTER_QUERY_PREFIX.length)] = value
        }
    }
    return { v: query?.v, colors: query?.[RASTER_COLORS_QUERY], filters, noStore: query?.[TILE_NO_STORE_QUERY] === "1" }
}

/**
 * SECURITY (authorization): the delivery credentials a request carries. `?t=` or `Authorization: Bearer kzt1....` (`?t=` wins if both).
 * A Bearer that does not start with kzt1. is treated as a management key (authenticated is set by AuthGateway and TenantAuthGateway).
 * A query given as an array (the same name twice) counts as missing
 */
export const TileAccessOf = (query: AnyObject | undefined, event: RequestEvent): TileAccess => {
    const str = (v: unknown): string | null => typeof v === "string" && v ? v : null
    const queryToken = str(query?.[TILE_TOKEN_QUERY])
    const bearer = BearerOf(event)
    const bearerToken = bearer?.startsWith(`${TILE_TOKEN_PREFIX}.`) ? bearer : null
    return {
        admin: !!event.authenticated,
        token: queryToken ?? bearerToken,
        tokenInQuery: !!queryToken,
        internal: str(query?.[TILE_INTERNAL_PASS_QUERY]),
    }
}

/** Range check of XYZ tile coordinates at zoom `z` (0 <= x,y < 2^z) */
export const IsValidTileCoord = (z: number, x: number, y: number): boolean => {
    if (z < 0 || z > 24) { return false }
    const max = 2 ** z
    return x >= 0 && x < max && y >= 0 && y < max
}

const gunzipAsync = promisify(gunzip)

/**
 * SECURITY (information leak): errors of unauthenticated tile endpoints return only the reason, since PG messages contain column, table
 * and role names. The details go to the log (except these: not_found is frequent and carries nothing)
 */
const QUIET_TILE_ERRORS = ["not_found", TILE_CLIENT_CLOSED, "tile_token_required", "tile_token_expired"]

/**
 * Aborts when the client closes the connection before the response is finished. MapLibre aborts on every pan and zoom.
 * A tile whose sharing requests have all aborted is skipped once a connection is obtained (RenderTile in tile.ts)
 */
const closedSignal = (req: Request): AbortSignal => {
    const ac = new AbortController()
    const res = req.res
    if (!res || req.socket?.destroyed) { ac.abort(); return ac.signal }
    res.once("close", () => { if (!res.writableFinished) { ac.abort() } })
    return ac.signal
}

/**
 * Error responses are not kept by shared caches (CDN). Without Cache-Control, some CDNs keep 404s and the like for a default time,
 * so "not yet" for a layer being built, or an error already fixed, would keep being served
 */
export const NoStore = (res: ResponseData): ResponseData => ({ ...res, headers: { ...res.headers, "Cache-Control": "no-store" } })

export const HandleTileError = (e: unknown): ResponseData => {
    if (e instanceof LayerError) {
        if (!QUIET_TILE_ERRORS.includes(e.reason)) { console.warn("[TILES]", e.reason, e.message) }
        return NoStore(ResponseApiError({ statusCode: e.statusCode, position: "TILES", reason: e.reason }))
    }
    console.error("[TILES]", "unexpected error", e)
    return NoStore(ResponseApiError({ statusCode: 500, position: "TILES", reason: "system_error" }))
}

/**
 * `GET /tiles/:layer_id/:z/:x/:y.pbf` (no authentication). SECURITY (authorization): in strict mode with TILE_VERIFY_KEYS set,
 * private layers need a tile token (TileAccessOf).
 * Rasters use the same shape `:y[@2x].png|webp` (`?colors=` reduces colors), rendered by kazamap-render (501 without RENDER_URL).
 * Features are `GET /tiles/:layer_id/features?lng=&lat=&z=` and `/tiles/:layer_id/:z/:x/:y/features` (FeaturesResponse; manager/features.ts).
 * Dynamic filters are `?q_xxx=` (parameters without `q_` are reserved; SplitTileQuery).
 *
 * Known caveat: the router matches a reserved method name such as `get_index` when `path[0]` equals it (see router.ts).
 * This is an edge case that only affects a `layer_id` that is literally "index", and `refresh`/`jobs`/`export` on `/layers`
 * already behave the same way.
 */
/**
 * `GET /tiles/:layer_id/:z/:x/:y[@2x].png|webp` (and the per-map `GET /maps/:map_uid/...`; service/maps.ts). Cache headers are as for MVT
 * (immutable when `?v=` is the current cache_buster). get receives the variant and renders it (GetRasterTile, GetMapRasterTile)
 */
export const RasterResponse = async (parsed: ParsedTilePath, query: TileQuery, get: (variant: RasterVariant) => Promise<RasterTileResult>): Promise<ResponseData> => {
    const format = parsed.ext as RasterFormat
    const ratio = ParseRasterRatio(parsed.scale)
    const colors = ParseRasterColors(format, query.colors)
    if (ratio === null || colors === undefined) { return NoStore(ResponseStatusCode(404)) }
    try {
        const result = await get({ format, ratio, colors })
        // The ETag changes per style and variant (with param_hash alone, a changed style would still get 304 and keep the old image)
        const cache = ApplyTileGrantHeaders(TileCacheHeaders(query.v, `${result.paramHash}${result.variant}`, result.cacheBuster), result.grant ?? { via: "open" })
        return { statusCode: 200, headers: { "Content-Type": RasterContentType(format), ...cache }, body: result.buffer }
    } catch (e) {
        return HandleTileError(e)
    }
}

/**
 * The feature API endpoints. For `[id, "features"]` (a point, `?lng=&lat=&z=`) or `[id, z, x, y, "features"]` (a tile), passes the target
 * to get and builds the response. Otherwise null (on to the tile and image endpoints)
 */
export const FeaturesResponse = async (
    path: string[] | undefined, query: AnyObject, get: (target: { lng: number, lat: number, z: number, radius: number } | { z: number, x: number, y: number }) => Promise<FeaturesResult>,
): Promise<ResponseData | null> => {
    const segs = path ?? []
    if (segs.at(-1) !== "features" || (segs.length !== 2 && segs.length !== 5)) { return null }
    if (!LAYER_ID_PATTERN.test(segs[0])) { return NoStore(ResponseStatusCode(404)) }
    try {
        let target: Parameters<typeof get>[0]
        if (segs.length === 2) {
            target = ParseFeaturePoint(query)
        } else {
            const [z, x, y] = segs.slice(1, 4).map(Number)
            if (![z, x, y].every(n => Number.isInteger(n)) || !IsValidTileCoord(z, x, y)) { return NoStore(ResponseStatusCode(404)) }
            target = { z, x, y }
        }
        const result = await get(target)
        return { statusCode: 200, headers: { "Content-Type": "application/json", "Cache-Control": result.cacheControl }, body: { result: true, features: result.features } }
    } catch (e) {
        return HandleTileError(e)
    }
}

const TilesService = () => {
    const get_index: ServiceDef = [async (params, event) => {
        const query = params.queryString as AnyObject ?? {}
        const features = await FeaturesResponse(params.path, query, target => {
            const tileQuery = SplitTileQuery(query)
            return GetLayerFeatures(params.path![0], target, ParseFeatureOptions(query), tileQuery.filters, tileQuery.v, TileAccessOf(query, event))
        })
        if (features) { return features }

        const parsed = ParseTilePath(params.path)
        if (!parsed) { return NoStore(ResponseStatusCode(404)) }
        const { layerId, z, x, y, ext } = parsed

        if (!IsValidTileCoord(z, x, y)) { return NoStore(ResponseStatusCode(404)) }
        if (RASTER_FORMATS.includes(ext as RasterFormat)) {
            const query = SplitTileQuery(params.queryString as AnyObject)
            return RasterResponse(parsed, query, variant => GetRasterTile(layerId, z, x, y, variant, query.filters, TileAccessOf(params.queryString as AnyObject, event)))
        }
        if (ext !== "pbf" || parsed.scale) { return NoStore(ResponseStatusCode(404)) }

        try {
            const query = SplitTileQuery(params.queryString as AnyObject)
            const access = TileAccessOf(params.queryString as AnyObject, event)
            const result = await GetTile(layerId, z, x, y, query.filters, query.v, access, closedSignal(event), { store: !query.noStore })
            // ST_AsMVT returns an empty (zero-length) bytea rather than NULL for no rows, so the length is checked too
            if (!result.buffer || result.buffer.length === 0) { return { statusCode: 204, headers: result.headers } }
            const headers = { "Content-Type": "application/vnd.mapbox-vector-tile", ...result.headers, "Vary": "Accept-Encoding" }
            // Tiles are stored gzipped. Clients that do not accept gzip (curl without Accept-Encoding and so on) get them decompressed
            if (!event.acceptsEncodings("gzip")) {
                return { statusCode: 200, headers, body: await gunzipAsync(result.buffer) }
            }
            return {
                statusCode: 200,
                // The ETag differs per representation, so shared caches never mix up the raw and gzip versions of the same URL
                headers: { ...headers, "Content-Encoding": "gzip", ...(result.headers.ETag ? { ETag: result.headers.ETag.replace(/"$/, "-gzip\"") } : {}) },
                body: result.buffer,
            }
        } catch (e) {
            return HandleTileError(e)
        }
    }, { allowGuest: true, enableSubPath: true }]

    return { get_index }
}

export default TilesService
