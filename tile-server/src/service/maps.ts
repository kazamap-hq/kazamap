import _ from "ansuko"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { HandleResponseServiceDef, ServiceDef } from "@src/router"
import { Response } from "express"
import { AnyObject } from "kazamap-shared/types"
import { LayerError } from "@src/manager/layer_sql"
import { DeleteMapStyle, GetMapStyleByUid, PutMapStyle } from "@src/manager/map_style"
import { GetMapRasterTile, RASTER_FORMATS, RasterEnabled, RasterFormat } from "@src/manager/raster"
import { CreateMapSeed, FindMapSeedJob } from "@src/manager/seed"
import { CreateMapPmtilesExport, FindMapPmtilesJob, GetMapPmtilesDownloadPath } from "@src/manager/pmtiles"
import { AssertDestinationOpenToKeyless } from "@src/manager/destination"
import { FeaturesResponse, IsValidTileCoord, NoStore, ParseTilePath, RasterResponse, SplitTileQuery, TileAccessOf } from "./tiles"
import { GetMapFeatures, ParseFeatureOptions } from "@src/manager/features"
import { HandleSeedRequest, SendPmtilesDownload } from "./layers"

/**
 * Raster tiles per map.
 *   GET    /maps/:public_id/:z/:x/:y[@2x].png|webp Map image (no authentication). public_id is by default an id separate from the map uid.
 *                                                  `?colors=` reduces colors. No dynamic filters. SECURITY (authorization): maps with
 *                                                  private layers in strict mode need a tile token (l is map:<public_id>)
 *   GET    /maps/:public_id/features?lng=&lat=&z=   Map features (no authentication; manager/features.ts). `/maps/:public_id/:z/:x/:y/features`
 *                                                  returns every feature of the tile. Same tokens as the map image (l is map:<public_id>)
 *   PUT    /maps/:map_uid                          Stores the style and its layers (by the API when a map is saved). Body
 *                                                  `{ style, layer_ids, bump_cache_buster?, url_id?, regenerate_public_id? }`. The response row has public_id
 *   DELETE /maps/:map_uid                          Deletes it (when the API deletes the map)
 *   GET    /maps/:map_uid/info                     The image URL's id, cache_buster and whether this tile server can render (the API shows
 *                                                  it as the image tile URL on screen)
 *   POST   /maps/:map_uid/seed                     Renders the map images ahead (body as for layer seed; format is png (default) or webp; no params)
 *   POST   /maps/:map_uid/export/pmtiles           PMTiles of the map images (body as for layer export; format is png (default) or webp)
 *   GET    /maps/:map_uid/jobs/:job_uid            Status of a seed or PMTiles export job
 *   GET    /maps/:map_uid/jobs/:job_uid/file       Downloads the PMTiles of the download destination (as for layers; the API decides who
 *                                                  is allowed and relays it)
 */

const handleMapError = (e: unknown): ResponseData => {
    if (e instanceof LayerError) {
        return ResponseApiError({ statusCode: e.statusCode, position: "MAPS", ..._.pick(e, ["reason", "message"]) })
    }
    console.error("[MAPS]", "unexpected error", e)
    return ResponseApiError({ statusCode: 500, position: "MAPS", reason: "system_error", message: (e as Error)?.message })
}

const MapsService = () => {
    const get_index: ServiceDef = [async (params, event) => {
        const query = params.queryString as AnyObject ?? {}
        const access = TileAccessOf(query, event)
        const features = await FeaturesResponse(params.path, query, target => GetMapFeatures(params.path![0], target, ParseFeatureOptions(query), access))
        if (features) { return features }
        const parsed = ParseTilePath(params.path)
        if (!parsed || !RASTER_FORMATS.includes(parsed.ext as RasterFormat)) { return NoStore(ResponseStatusCode(404)) }
        const { layerId: publicId, z, x, y } = parsed
        if (!IsValidTileCoord(z, x, y)) { return NoStore(ResponseStatusCode(404)) }
        return RasterResponse(parsed, SplitTileQuery(query), variant => GetMapRasterTile(publicId, z, x, y, variant, access))
    }, { allowGuest: true, enableSubPath: true }]

    const put_index: ServiceDef = [async params => {
        const [uid, ...rest] = params.path ?? []
        if (!uid || rest.length) { return ResponseStatusCode(404) }
        try {
            return ResponseJson({ rows: [await PutMapStyle(uid, (params.data ?? {}) as AnyObject)] })
        } catch (e) {
            return handleMapError(e)
        }
    }, { enableSubPath: true }]

    const delete_index: ServiceDef = [async params => {
        const [uid, ...rest] = params.path ?? []
        if (!uid || rest.length) { return ResponseStatusCode(404) }
        try {
            return await DeleteMapStyle(uid) ? ResponseJson({ map_uid: uid }) : ResponseStatusCode(404)
        } catch (e) {
            return handleMapError(e)
        }
    }, { enableSubPath: true }]

    /** `GET /maps/:map_uid/info` (the router consumes `path[1]="info"`). 404 for maps whose style has not been received yet */
    const get_info: ServiceDef = [async params => {
        const [uid, ...rest] = params.path ?? []
        if (!uid || rest.length) { return ResponseStatusCode(404) }
        try {
            const row = await GetMapStyleByUid(uid)
            if (!row) { return ResponseStatusCode(404) }
            return ResponseJson({ rows: [{ ..._.pick(row, ["map_uid", "public_id", "cache_buster", "updated_at"]), raster_enabled: RasterEnabled() }] })
        } catch (e) {
            return handleMapError(e)
        }
    }, { enableSubPath: true }]

    /** `POST /maps/:map_uid/seed` (the router consumes `path[1]="seed"` and passes `params.path = [map_uid]`) */
    const post_seed: HandleResponseServiceDef = [async (params, event) => {
        const [uid, ...rest] = params.path ?? []
        if (!uid || rest.length) { params.response.status(404).end(); return }
        await HandleSeedRequest(params, event, { map_uid: uid }, (input, opts) => CreateMapSeed(uid, input, opts), handleMapError)
    }, { handleResponse: true }]

    /** `POST /maps/:map_uid/export/pmtiles` (the router consumes `path[1]="export"` and passes `params.path = [map_uid, "pmtiles"]`) */
    const post_export: ServiceDef = [async (params, event) => {
        const [uid, action, ...rest] = params.path ?? []
        if (!uid || action !== "pmtiles" || rest.length) { return ResponseStatusCode(404) }
        const input = _.pick((params.data ?? {}) as AnyObject, ["min_zoom", "max_zoom", "destination", "mode", "format", "ratio", "colors"])
        try {
            // SECURITY (authorization, destinations): keyless requests may only use destinations with keyless: true (as for layer export)
            if (!event.authenticated) { AssertDestinationOpenToKeyless(input.destination) }
            const result = await CreateMapPmtilesExport(uid, input)
            return ResponseJson(result.mode === "async" ? _.pick(result, ["map_uid", "job_uid", "status", "job_status_url"]) : result.row)
        } catch (e) {
            return handleMapError(e)
        }
    }, { enableSubPath: true }]

    /** `GET /maps/:map_uid/jobs/:job_uid[/file]` (the router consumes `path[1]="jobs"`) */
    const get_jobs: HandleResponseServiceDef = [async (params, event) => {
        const res = params.response as Response
        const [uid, jobUid, sub, ...rest] = params.path ?? []
        if (!uid || !jobUid || rest.length || (sub !== undefined && sub !== "file")) { res.status(404).end(); return }
        try {
            if (sub === "file") {
                await SendPmtilesDownload(res, await GetMapPmtilesDownloadPath(uid, jobUid, !event.authenticated), `map-${uid}-${jobUid}.pmtiles`)
                return
            }
            const row = await FindMapSeedJob(uid, jobUid) ?? await FindMapPmtilesJob(uid, jobUid)
            ExpressResponse(res, row ? ResponseJson(row) : ResponseStatusCode(404))
        } catch (e) {
            ExpressResponse(res, handleMapError(e))
        }
    }, { enableSubPath: true, handleResponse: true }]

    return { get_index, put_index, delete_index, get_info, post_seed, post_export, get_jobs }
}

export default MapsService
