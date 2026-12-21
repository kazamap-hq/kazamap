import { Response } from "express"
import { HandleResponseServiceDef } from "@src/router"
import {
    GetLatestAutoPmtilesFilePath, GetLatestAutoRasterPmtilesFilePath, GetMapPmtilesFilePath, GetPmtilesFilePath, GetRasterPmtilesFilePath, PmtilesFile,
} from "@src/manager/pmtiles"
import { LayerError } from "@src/manager/layer_sql"
import { TileAccess } from "@src/manager/tile_token"
import { AnyObject } from "kazamap-shared/types"
import { ExpressResponse } from "@src/manager/api_gateway"
import { HandleTileError, TileAccessOf } from "./tiles"

/** Raster file names (`{version}.png.pmtiles`, `latest@2x.webp.pmtiles`, ...). The version is the row's version */
const RASTER_FILE = /^([A-Za-z0-9@_-]+\.(?:png|webp))\.pmtiles$/

/**
 * SECURITY (authorization): looks up the file to serve from the path (private ones check the tile token).
 * - `{layer_id}/{generation}.pmtiles`, `{layer_id}/latest.pmtiles`: MVT (latest is the last finished auto export; ScheduleAutoPmtilesExport in pmtiles.ts)
 * - `{layer_id}/{version}.{format}.pmtiles`, `{layer_id}/latest{@2x}{-c64}.{format}.pmtiles`: a layer's raster
 * - `_maps/{public_id}/{version}.{format}.pmtiles`: a map's raster (a different number of segments, so it never collides with a layer named `_maps`)
 */
const resolvePmtilesFile = async (path: string[] | undefined, access: TileAccess): Promise<PmtilesFile | null> => {
    const segments = path ?? []
    if (segments.length === 3 && segments[0] === "_maps") {
        const m = RASTER_FILE.exec(segments[2])
        return m && segments[1] ? GetMapPmtilesFilePath(segments[1], m[1], access) : null
    }
    const [layerId, fileName] = segments
    if (segments.length !== 2 || !layerId || !fileName) { return null }
    if (fileName === "latest.pmtiles") { return GetLatestAutoPmtilesFilePath(layerId, access) }
    const generation = /^(\d+)\.pmtiles$/.exec(fileName)
    if (generation) { return GetPmtilesFilePath(layerId, Number(generation[1]), access) }
    const raster = RASTER_FILE.exec(fileName)
    if (!raster) { return null }
    return raster[1].startsWith("latest") ? GetLatestAutoRasterPmtilesFilePath(layerId, fileName, access) : GetRasterPmtilesFilePath(layerId, raster[1], access)
}

/**
 * `GET /pmtiles/:layer_id/:generation.pmtiles` (no authentication, like tile delivery). `latest.pmtiles` is the last finished auto export
 * (when the file changes, ETag and Last-Modified change, so PMTiles clients reload). Raster names (layers, maps) are in resolvePmtilesFile.
 * PMTiles clients (MapLibre's pmtiles:// implementation) read directly with HTTP Range, so the server has no slicing logic and leaves it
 * to `res.sendFile` (the `send` module supports Range).
 * The response shape differs from the other endpoints (raw binary), so it uses `handleResponse: true`, takes `response` directly and
 * finishes with `res.end()` itself (with `enableSubPath`, like `tiles`).
 */
/** Not-found responses are not kept by shared caches (CDN), so "missing" does not keep being served after an export */
const notFound = (res: Response): void => {
    if (!res.headersSent) { res.set("Cache-Control", "no-store") }
    res.status(404).end()
}

const PmtilesService = () => {
    const get_index: HandleResponseServiceDef = [async (params, event) => {
        const res = params.response as Response
        let file: PmtilesFile | null
        try {
            file = await resolvePmtilesFile(params.path, TileAccessOf(params.queryString as AnyObject, event))
        } catch (e) {
            // No token (403), a role that cannot be served (403) or invalid keys (503) return only the reason, as for tiles
            if (!(e instanceof LayerError)) { throw e }
            ExpressResponse(res, HandleTileError(e))
            return
        }
        if (!file) { notFound(res); return }
        // SECURITY (caching): access granted in a way shared caches must not keep (Bearer, management key, internal pass) is private
        // (send's default is public, max-age=0)
        const options = file.grant.via === "private" ? { cacheControl: false, headers: { "Cache-Control": "private, max-age=0" } } : {}

        // res.sendFile completes its callback asynchronously. The router checks res.writableEnded when the handler's Promise resolves,
        // so this must wait until the callback has run.
        const filePath = file.path
        await new Promise<void>((resolve) => {
            res.sendFile(filePath, options, (err) => {
                if (err && !res.writableEnded) { notFound(res) }
                resolve()
            })
        })
    }, { allowGuest: true, enableSubPath: true, handleResponse: true }]

    return { get_index }
}

export default PmtilesService
