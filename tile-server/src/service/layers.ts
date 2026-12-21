import _ from "ansuko"
import { Response } from "express"
import { PreferredMediaType } from "kazamap-shared/helpers/accept"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { AnyObject } from "kazamap-shared/types"
import {
    CreateLayer, UpdateLayer, DeleteLayer, RefreshLayer, BumpLayersByTag, GetJob, GetLayers, LayerResult, SetLayerVisibility, FetchLayerRow,
} from "@src/manager/layer"
import { LayerError } from "@src/manager/layer_sql"
import { AutoPmtilesDestinationOf, CreatePmtilesExport, GetPmtilesDownloadPath, PmtilesExportResult } from "@src/manager/pmtiles"
import { CreateTileSeed, TileSeedProgress, TileSeedResult, TileSeedRunOptions } from "@src/manager/seed"
import { AssertDestinationOpenToKeyless, IsDestinationOpenToKeyless } from "@src/manager/destination"
import type { RequestEvent, RequestParams } from "@src/app"

const exportResponseBody = (result: PmtilesExportResult | TileSeedResult): AnyObject =>
    result.mode === "async"
        ? _.pick(result, ["layer_id", "map_uid", "job_uid", "status", "job_status_url"])
        : result.row

const layerResponseBody = (result: LayerResult): AnyObject =>
    result.mode === "async"
        ? _.pick(result, ["layer_id", "job_uid", "status", "job_status_url"])
        : result.row as unknown as AnyObject

const handleLayerError = (e: unknown): ResponseData => {
    if (e instanceof LayerError) {
        return ResponseApiError({ statusCode: e.statusCode, position: "LAYERS", ..._.pick(e, ["reason", "message"]), detail: e.detail as AnyObject })
    }
    console.error("[LAYERS]", "unexpected error", e)
    return ResponseApiError({ statusCode: 500, position: "LAYERS", reason: "system_error", message: (e as Error)?.message })
}

/**
 * SECURITY (authorization, keyless requests): a request that sent no key (passed as keyless with TILE_SERVER_AUTH=none or a tenant's
 * auth: none). It may only use destinations with keyless: true
 */
const isKeyless = (event: RequestEvent): boolean => !event.authenticated

/**
 * SECURITY (authorization, visibility): only requests that sent a key may set visibility (public or private delivery in strict mode),
 * so a keyless endpoint cannot make a private layer public. private on creation (same as the default) is allowed
 */
const assertKeylessVisibility = (event: RequestEvent, data: AnyObject, creating: boolean): void => {
    if (!isKeyless(event) || _.isUndefined(data.visibility) || (creating && data.visibility === "private")) { return }
    throw new LayerError("visibility_forbidden", 403, "changing the visibility needs the API key")
}

/**
 * SECURITY (authorization, destinations): on keyless requests, throws 403 unless the destinations in the body (destination,
 * auto_pmtiles.destination) have keyless: true
 */
const assertKeylessDestinations = (event: RequestEvent, data: AnyObject): void => {
    if (!isKeyless(event)) { return }
    AssertDestinationOpenToKeyless(data.destination)
    if (_.isPlainObject(data.auto_pmtiles)) { AssertDestinationOpenToKeyless((data.auto_pmtiles as AnyObject).destination) }
}

/**
 * Returns a PMTiles file of the download destination as an attachment (jobs/:job_uid/file of layers and maps; 404 if missing;
 * Range by res.sendFile)
 */
export const SendPmtilesDownload = async (res: Response, filePath: string | null, fileName: string): Promise<void> => {
    if (!filePath) { res.status(404).end(); return }
    // attachment sets Content-Type from the extension (octet-stream for the unknown .pmtiles), so it is overwritten afterwards
    res.attachment(fileName)
    res.setHeader("Content-Type", "application/vnd.pmtiles")
    await new Promise<void>((resolve) => {
        res.sendFile(filePath, (err) => {
            if (err && !res.headersSent) { res.status(404).end() }
            resolve()
        })
    })
}

/** Shared pattern of the endpoints: run, format JSON on success, hand failures to handleLayerError */
const runLayerAction = async <T>(action: () => Promise<T>, toResponse: (result: T) => ResponseData): Promise<ResponseData> => {
    try {
        return toResponse(await action())
    } catch (e) {
        return handleLayerError(e)
    }
}

/**
 * Interval for writing streamed progress (dots while copying, overwriting the line while rendering, SSE progress). Writing steadily
 * also avoids idle timeouts upstream
 */
const SEED_STREAM_TICK_MS = 1000
/** With text/plain, how often the line is rewritten even if unchanged (well below upstream idle timeouts) */
const SEED_STREAM_KEEPALIVE_MS = 15_000
/** Response formats of a sync seed (chosen by Accept; JSON by default) */
const SEED_MEDIA_TYPES = ["application/json", "text/event-stream", "text/plain"] as const

const SEED_PHASE_LABELS: Record<TileSeedProgress["phase"], string> = {
    snapshot: "copying snapshot",
    bbox: "finding data extent",
    render: "rendering",
}

const renderLine = (p: TileSeedProgress): string => {
    const total = p.total_estimate
    const pct = total ? Math.floor((p.done / total) * 100) : null
    return `rendering ${p.done}/${total ?? "?"} tiles${pct === null ? "" : ` (${pct}%)`} [${p.threads_active} threads]`
}

/**
 * Streams the progress of a sync seed.
 * - `text/plain`: lines readable as is with curl (`curl -N`). Adds a `.` every second while copying and overwrites the line with `\r` while rendering
 * - `text/event-stream`: SSE in the same shape as `/setup` (`data: {progress}`, `event: done` (row), `event: error`). Read by the API and the CLI
 * Errors after streaming starts cannot change the HTTP status (it stays 200), so they come as the last line or an error event.
 * The seed continues if the connection drops (there is no abort)
 */
const seedStream = (res: Response, kind: "text" | "sse", subject: { layer_id: string } | { map_uid: string }, input: AnyObject) => {
    let latest: TileSeedProgress | null = null
    let shownPhase: TileSeedProgress["phase"] | null = null
    let lastRender = ""
    let lastWriteAt = 0
    let timer: NodeJS.Timeout | null = null
    const write = (chunk: string) => { if (!res.writableEnded && !res.destroyed) { res.write(chunk) } }

    const tick = () => {
        if (!latest) { return }
        if (kind === "sse") { write(`data: ${_.jsonStringify(latest)}\n\n`); return }
        if (latest.phase !== shownPhase) {
            write(`${shownPhase ? "\n" : ""}${latest.phase === "render" ? "" : SEED_PHASE_LABELS[latest.phase]}`)
            shownPhase = latest.phase
            lastRender = ""
        }
        if (latest.phase === "render") {
            const line = renderLine(latest)
            // Rewrite every SEED_STREAM_KEEPALIVE_MS even if unchanged: with heavy tiles nothing may finish for a while, and an upstream idle
            // timeout (nginx's 60 seconds) would cut the connection
            if (line !== lastRender || Date.now() - lastWriteAt >= SEED_STREAM_KEEPALIVE_MS) {
                write(`\r${line.padEnd(lastRender.length)}`)
                lastRender = line
                lastWriteAt = Date.now()
            }
        } else {
            write(".")
        }
    }

    return {
        onStart: (jobUid: string) => {
            res.status(200)
            res.setHeader("Content-Type", kind === "sse" ? "text/event-stream" : "text/plain; charset=utf-8")
            res.setHeader("Cache-Control", "no-cache, no-transform")
            res.setHeader("X-Accel-Buffering", "no")
            res.flushHeaders()
            if (kind === "sse") {
                write(`event: start\ndata: ${_.jsonStringify({ ...subject, job_uid: jobUid })}\n\n`)
            } else {
                const name = "layer_id" in subject ? `layer ${subject.layer_id}` : `map ${subject.map_uid}`
                write(`seed ${jobUid}: ${name}, z${input.min_zoom ?? 0}-${input.max_zoom}${input.format && input.format !== "pbf" ? ` (${input.format})` : ""}\n`)
            }
            timer = setInterval(tick, SEED_STREAM_TICK_MS)
        },
        onProgress: (p: TileSeedProgress) => { latest = p },
        finish: (row: AnyObject) => {
            if (timer) { clearInterval(timer) }
            tick()
            if (kind === "sse") {
                write(`event: done\ndata: ${_.jsonStringify(row)}\n\n`)
            } else {
                write(`\ndone: rendered ${row.tile_count}, cached ${row.cached_count}, skipped ${row.skipped_count} of ${row.total_estimate} tiles\n`)
            }
            res.end()
        },
        fail: (e: LayerError | { reason: string, message?: string }) => {
            if (timer) { clearInterval(timer) }
            if (kind === "sse") {
                write(`event: error\ndata: ${_.jsonStringify(_.pick(e, ["reason", "message"]))}\n\n`)
            } else {
                write(`\nerror: ${e.reason}: ${e.message ?? ""}\n`)
            }
            res.end()
        },
    }
}

/**
 * Handles seed requests (`POST /layers/:id/seed`, `POST /maps/:map_uid/seed`). A sync call with `Accept: text/plain` or `text/event-stream`
 * streams the progress (seedStream); anything else, and async, returns JSON. Body validation, the 422 for count and size, and 404 happen
 * before streaming starts, so they are always JSON errors
 */
export const HandleSeedRequest = async (
    params: HandleResponseRequestParams, event: RequestEvent, subject: { layer_id: string } | { map_uid: string },
    create: (input: AnyObject, opts?: TileSeedRunOptions) => Promise<TileSeedResult>, handleError: (e: unknown) => ResponseData,
): Promise<void> => {
    const res = params.response
    const data = (params.data ?? {}) as AnyObject
    const input = _.pick(data, ["min_zoom", "max_zoom", "bbox", "params", "threads", "destination", "mode", "format", "ratio", "colors"])
    try {
        assertKeylessDestinations(event, input)
    } catch (e) {
        ExpressResponse(res, handleError(e))
        return
    }

    // Accept is chosen by q and order (with includes, axios's default `application/json, text/plain, */*` would turn into text/plain)
    const preferred = PreferredMediaType(params.headers?.accept as string | undefined, SEED_MEDIA_TYPES, "application/json")
    const kind = (input.mode ?? "sync") !== "sync" ? null
        : preferred === "text/event-stream" ? "sse" : preferred === "text/plain" ? "text" : null
    if (!kind) {
        try {
            ExpressResponse(res, ResponseJson(exportResponseBody(await create(input))))
        } catch (e) {
            ExpressResponse(res, handleError(e))
        }
        return
    }

    const stream = seedStream(res, kind, subject, input)
    let started = false
    try {
        const result = await create(input, {
            onStart: jobUid => { started = true; stream.onStart(jobUid) },
            onProgress: stream.onProgress,
        })
        stream.finish(result.mode === "sync" ? result.row : {})
    } catch (e) {
        if (!started) { ExpressResponse(res, handleError(e)); return }
        stream.fail(e instanceof LayerError ? e : { reason: "system_error", message: (e as Error)?.message })
    }
}

const LayerService = () => {

    /** `POST /layers` */
    const post_index: ServiceDef = async (params, event) => {
        const data = (params.data ?? {}) as AnyObject
        const input = {
            ..._.pick(data, ["layer_id", "sql", "values", "geom_column", "cache_mode", "cache_ttl_seconds", "params_schema", "style", "tags", "mode", "pg_role", "search_path", "auto_seed_max_zoom", "auto_seed_raster", "auto_pmtiles", "simplify", "label_columns", "columns", "visibility"]),
            role_login: _.toBool(data.role_login) ?? false,
        }

        return runLayerAction(async () => {
            assertKeylessDestinations(event, input)
            assertKeylessVisibility(event, input, true)
            return CreateLayer(input)
        }, result => ResponseJson(layerResponseBody(result)))
    }

    /**
     * `GET /layers?ids=a,b,...` (batch read; also used for a single layer). With `&pg_role=<name>`, rows get pg_role_matches.
     * SECURITY (information leak): ignored on keyless requests, so this is not an endpoint for guessing role names
     */
    const get_index: ServiceDef = async (params, event) => {
        if (!_.isEmpty(params.path)) { return ResponseStatusCode(404) }
        return runLayerAction(() => GetLayers(params.queryString?.ids, isKeyless(event) ? undefined : params.queryString?.pg_role), ResponseJson)
    }

    /** `PATCH /layers/:id`. visibility is updated first and separately (no rebuild); if nothing else is given, the row is returned */
    const patch_index: ServiceDef = async (params, event) => {
        const layerId = _.first(params.path)
        if (!layerId) { return ResponseStatusCode(404) }
        const data = (params.data ?? {}) as AnyObject
        if (!_.isUndefined(data.visibility)) {
            const rest = _.omit(data, ["visibility"])
            const done = await runLayerAction(async () => {
                assertKeylessVisibility(event, data, false)
                await SetLayerVisibility(layerId, data.visibility)
                return FetchLayerRow(layerId)
            }, ResponseJson)
            if (done.statusCode && done.statusCode !== 200) { return done }
            if (_.isEmpty(rest)) { return done }
            params = { ...params, data: rest }
        }
        return patchLayer(params, event, layerId)
    }

    const patchLayer = async (params: RequestParams, event: RequestEvent, layerId: string): Promise<ResponseData> => {
        const data = (params.data ?? {}) as AnyObject
        const input = {
            ..._.pick(data, ["sql", "values", "geom_column", "cache_mode", "cache_ttl_seconds", "params_schema", "style", "tags", "mode", "pg_role", "search_path", "auto_seed_max_zoom", "auto_seed_raster", "auto_pmtiles", "simplify", "label_columns", "columns"]),
            bump_cache_buster: _.toBool(data.bump_cache_buster) ?? false,
            role_login: _.toBool(data.role_login) ?? false,
        }

        return runLayerAction(async () => {
            assertKeylessDestinations(event, input)
            // SECURITY (authorization, destinations): a layer that auto-exports to a destination without keyless: true cannot be changed
            // without a key, since that would overwrite the destination's latest.pmtiles with the new contents (the same idea as the API's
            // auto_pmtiles_forbidden). Allowed if the same request stops the export (auto_pmtiles: null)
            const current = isKeyless(event) && !(Object.hasOwn(input, "auto_pmtiles") && _.isNil(input.auto_pmtiles)) ? await AutoPmtilesDestinationOf(layerId) : null
            if (current && !IsDestinationOpenToKeyless(current)) {
                throw new LayerError("destination_forbidden", 403, `layer "${layerId}" exports to a destination; changing it needs the API key (or stop the export with auto_pmtiles: null)`)
            }
            return UpdateLayer(layerId, input)
        }, result => ResponseJson(layerResponseBody(result)))
    }

    /** `DELETE /layers/:id` */
    const delete_index: ServiceDef = async (params) => {
        const layerId = _.first(params.path)
        if (!layerId) { return ResponseStatusCode(404) }

        return runLayerAction(() => DeleteLayer(layerId), ResponseJson)
    }

    /** `POST /layers/bump` (the router consumes `path[0]="bump"`). Body { tag }: bumps cache_buster of direct layers with that tag */
    const post_bump: ServiceDef = async (params) => {
        const data = (params.data ?? {}) as AnyObject
        return runLayerAction(() => BumpLayersByTag(data.tag), ResponseJson)
    }

    /** `POST /layers/:id/refresh` (the router consumes `path[1]="refresh"` and passes `params.path = [layer_id]`) */
    const post_refresh: ServiceDef = async (params) => {
        const layerId = _.first(params.path)
        if (!layerId) { return ResponseStatusCode(404) }
        const data = (params.data ?? {}) as AnyObject
        const opts = { ..._.pick(data, ["mode"]), bump_cache_buster: _.toBool(data.bump_cache_buster) ?? false }

        return runLayerAction(() => RefreshLayer(layerId, opts), result => ResponseJson(layerResponseBody(result)))
    }

    /** `POST /layers/:id/export/pmtiles` (the router consumes `path[1]="export"` and passes `params.path = [layer_id, "pmtiles"]`) */
    const post_export: ServiceDef = [async (params, event) => {
        const [layerId, action] = params.path ?? []
        if (!layerId || action !== "pmtiles") { return ResponseStatusCode(404) }
        const data = (params.data ?? {}) as AnyObject
        const input = _.pick(data, ["min_zoom", "max_zoom", "destination", "mode", "format", "ratio", "colors"])

        return runLayerAction(async () => { assertKeylessDestinations(event, input); return CreatePmtilesExport(layerId, input) }, result => ResponseJson(exportResponseBody(result)))
    }, { enableSubPath: true }]

    /**
     * `POST /layers/:id/seed` (the router consumes `path[1]="seed"` and passes `params.path = [layer_id]`).
     * A sync call with `Accept: text/plain` or `text/event-stream` streams the progress (seedStream); anything else, and async, returns JSON.
     * Body validation, the 422 for count and size, and 404 happen before streaming starts, so they are always JSON errors
     */
    const post_seed: HandleResponseServiceDef = [async (params, event) => {
        const layerId = _.first(params.path)
        if (!layerId) { params.response.status(404).end(); return }
        await HandleSeedRequest(params, event, { layer_id: layerId }, (input, opts) => CreateTileSeed(layerId, input, opts), handleLayerError)
    }, { handleResponse: true }]

    /**
     * `GET /layers/:id/jobs/:job_uid` (the router consumes `path[1]="jobs"` and passes `params.path = [layer_id, job_uid]`).
     * `GET /layers/:id/jobs/:job_uid/file` downloads the PMTiles of the download destination (Bearer; the API decides who is allowed
     * and relays it). Range by res.sendFile (as with GET /pmtiles)
     */
    const get_jobs: HandleResponseServiceDef = [async (params, event) => {
        const res = params.response
        const [layerId, jobUid, sub, ...rest] = params.path ?? []
        if (!layerId || !jobUid || rest.length > 0 || (sub !== undefined && sub !== "file")) { res.status(404).end(); return }
        if (sub !== "file") {
            ExpressResponse(res, await runLayerAction(() => GetJob(layerId, jobUid), ResponseJson))
            return
        }
        let filePath: string | null
        try {
            filePath = await GetPmtilesDownloadPath(layerId, jobUid, isKeyless(event))
        } catch (e) {
            ExpressResponse(res, handleLayerError(e))
            return
        }
        await SendPmtilesDownload(res, filePath, `${layerId.replace(/[^A-Za-z0-9_-]/g, "_")}-${jobUid}.pmtiles`)
    }, { enableSubPath: true, handleResponse: true }]

    return {
        get_index,
        post_index,
        patch_index,
        delete_index,
        post_bump,
        post_refresh,
        post_export,
        post_seed,
        get_jobs,
    }
}

export default LayerService
