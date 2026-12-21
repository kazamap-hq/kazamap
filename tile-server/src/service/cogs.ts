import path from "node:path"
import { Response } from "express"
import { HandleResponseServiceDef } from "@src/router"
import { IsUid } from "kazamap-shared/uid"
import { TenantPathSegments } from "@src/manager/tenant_scope"

// Serves COGs of imported rasters. The API converts them to EPSG:3857 COGs and places them at <uid>/<generation>.tif in RASTER_DIR
// (a volume shared with the API); they are returned as is, served with Range by the tile server like PMTiles.
// MapLibre's maplibre-cog-protocol reads the header, overviews and tiles with HTTP Range, so slicing is left to `res.sendFile`
// (the send module supports Range). The registry (kazamap_meta.rasters) is not consulted: the API deletes the file with the raster.
//
// SECURITY (unauthenticated access, path traversal): no authentication (same as GET /tiles and GET /pmtiles). The URL has two UIDs
// (uid and generation), so it is hard to guess. Path segments must have the UID shape (UID characters and "-"), so no file outside
// RASTER_DIR is ever returned. When changing: keep the IsUid checks on both segments


const rasterRoot = (): string => process.env.RASTER_DIR || path.join(process.cwd(), "rasters")

/**
 * SECURITY (tenant isolation): `<uid>/<generation>.tif` -> file path, or null if malformed. Tenants (`/v1/<tenant>/cogs/...`) only look
 * under `RASTER_DIR/@<tenant>/`, so rasters placed by the default tenant's API are never served from a tenant's endpoint
 * (nothing is placed under tenants yet; that comes when the API supports v1)
 */
const resolveCogPath = (segments: string[] | undefined): string | null => {
    const [uid, file, ...rest] = segments ?? []
    if (!uid || !file || rest.length > 0 || !IsUid(uid)) { return null }
    const generation = file.endsWith(".tif") ? file.slice(0, -".tif".length) : null
    if (!IsUid(generation)) { return null }
    return path.join(rasterRoot(), ...TenantPathSegments(), uid, `${generation}.tif`)
}

/** `GET /cogs/:uid/:generation.tif` (no authentication) */
const CogsService = () => {
    const get_index: HandleResponseServiceDef = [async (params) => {
        const res = params.response as Response
        const filePath = resolveCogPath(params.path)
        if (!filePath) { res.status(404).end(); return }
        // The generation is in the file name and the contents never change, so allow long caching
        await new Promise<void>((resolve) => {
            res.sendFile(filePath, {
                headers: { "Content-Type": "image/tiff" },
                maxAge: "365d",
                immutable: true,
            }, (err) => {
                if (err && !res.writableEnded) { res.status(404).end() }
                resolve()
            })
        })
    }, { allowGuest: true, enableSubPath: true, handleResponse: true }]

    return { get_index }
}

export default CogsService
