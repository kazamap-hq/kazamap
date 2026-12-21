import _ from "ansuko"
import { Response } from "express"
import { ResponseApiError, ResponseData, ResponseJson } from "@src/manager/api_gateway"
import { HandleResponseServiceDef, ServiceDef } from "@src/router"
import { AnyObject } from "kazamap-shared/types"
import { LayerError } from "@src/manager/layer_sql"
import { CreateBasemapBuild, GetBasemapBuild, GetLatestBasemapFilePath } from "@src/manager/basemap"

/**
 * Generated basemap builds (manager/basemap.ts):
 * - `POST /basemaps/:id/build` (needs the key, even with TILE_SERVER_AUTH=none: requireApiKey)
 * - `GET /basemaps/:id/jobs/:job_uid` (needs the key)
 * - `GET /basemaps/:id/latest.pmtiles` (no authentication; res.sendFile answers Range requests, as with GET /pmtiles)
 */

const handleError = (e: unknown): ResponseData => {
    if (e instanceof LayerError) {
        return ResponseApiError({ statusCode: e.statusCode, position: "BASEMAPS", ..._.pick(e, ["reason", "message"]), detail: e.detail as AnyObject })
    }
    console.error("[BASEMAPS]", "unexpected error", e)
    return ResponseApiError({ statusCode: 500, position: "BASEMAPS", reason: "system_error", message: (e as Error)?.message })
}

/** Not-found responses are not kept by shared caches (CDN), as with GET /pmtiles */
const notFound = (res: Response): void => {
    if (!res.headersSent) { res.set("Cache-Control", "no-store") }
    res.status(404).end()
}

const BasemapService = () => {
    /** `POST /basemaps/:id/build` (the router consumes path[1]="build", so params.path = [id]) */
    const post_build: ServiceDef = [async (params) => {
        const [basemapId, ...rest] = params.path ?? []
        if (!basemapId || rest.length > 0) { return handleError(new LayerError("not_found", 404)) }
        try {
            const result = await CreateBasemapBuild(basemapId, params.data)
            return ResponseJson(result.mode === "async" ? _.pick(result, ["basemap_id", "job_uid", "status", "job_status_url"]) : result.row)
        } catch (e) {
            return handleError(e)
        }
    }, { requireApiKey: true }]

    /** `GET /basemaps/:id/jobs/:job_uid` (params.path = [id, job_uid]) */
    const get_jobs: ServiceDef = [async (params) => {
        const [basemapId, jobUid, ...rest] = params.path ?? []
        if (!basemapId || !jobUid || rest.length > 0) { return handleError(new LayerError("not_found", 404)) }
        try {
            const row = await GetBasemapBuild(basemapId, jobUid)
            return row ? ResponseJson(row) : handleError(new LayerError("not_found", 404))
        } catch (e) {
            return handleError(e)
        }
    }, { requireApiKey: true, enableSubPath: true }]

    /** `GET /basemaps/:id/latest.pmtiles` */
    const get_index: HandleResponseServiceDef = [async (params) => {
        const res = params.response as Response
        const [basemapId, file, ...rest] = params.path ?? []
        if (!basemapId || file !== "latest.pmtiles" || rest.length > 0) { notFound(res); return }
        const filePath = await GetLatestBasemapFilePath(basemapId)
        if (!filePath) { notFound(res); return }
        // SECURITY (path traversal): the storage segment (.basemaps) starts with ".", so send's default (dotfiles: ignore) would return 404.
        // The path has been confirmed by GetLatestBasemapFilePath to be inside the storage location
        await new Promise<void>((resolve) => {
            res.sendFile(filePath, { dotfiles: "allow" }, (err) => {
                if (err && !res.writableEnded) { notFound(res) }
                resolve()
            })
        })
    }, { allowGuest: true, enableSubPath: true, handleResponse: true }]

    return { post_build, get_jobs, get_index }
}

export default BasemapService
