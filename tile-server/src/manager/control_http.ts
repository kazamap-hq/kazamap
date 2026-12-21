import { Request, Response } from "express"
import _ from "ansuko"
import { DEFAULT_TENANT } from "kazamap-shared/helpers/db"
import { ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { BearerOf, MatchesAdminKey, MatchesStatusToken } from "@src/gateway/auth"
import { ClearControlRequest, ControlRequestDone, DEFAULT_CONTROL_TIMEOUT_SEC, GetControlRequest, LiveTasks, PublishCacheClear, PutControlRequest } from "./control"
import { LoadServers } from "./servers"

/**
 * SECURITY (authentication, control endpoints): `POST /control/restart` and `POST /control/cache/clear`, mounted before every gateway
 * and also accepted by serve tasks. Needs the admin key or the monitoring token (TILE_SERVER_STATUS_TOKEN). They only restart and
 * clear caches and never touch layers, SQL or settings, so a leaked token can at worst slow down delivery.
 * When changing: never add operations here that read or change data or settings.
 * - restart: places the same request as the CLI's `kazamap-tile restart` (tasks drain and exit one at a time). There is only one
 *   request, so further requests return 409 until it is done (repeated calls do not pile up)
 * - cache/clear: notifies every task over pub/sub; each task clears its own tile cache and layer metadata. DB cache tables are kept
 */

const allowed = (req: Request): boolean => {
    const bearer = BearerOf(req)
    return MatchesAdminKey(bearer) || MatchesStatusToken(bearer)
}

const fail = (res: Response, status: number, message: string) => res.status(status).json({ result: false, message })

/** body: { timeout_sec?: 0-86400 (default 600), force?: boolean } */
export const ControlRestartHandler = async (req: Request, res: Response) => {
    if (!allowed(req)) { return res.status(401).end() }
    if (!RedisValidConfig()) { return fail(res, 503, "no redis config; restart is delivered to each task via Redis") }
    const body = (req.body ?? {}) as { timeout_sec?: unknown, force?: unknown }
    const timeoutSec = _.isNil(body.timeout_sec) ? DEFAULT_CONTROL_TIMEOUT_SEC : body.timeout_sec
    if (!Number.isInteger(timeoutSec) || (timeoutSec as number) < 0 || (timeoutSec as number) > 86400) {
        return fail(res, 400, "timeout_sec must be an integer between 0 and 86400")
    }
    if (!_.isNil(body.force) && typeof body.force !== "boolean") { return fail(res, 400, "force must be a boolean") }
    // Only one request at a time, as with the CLI. A finished request is cleared and replaced
    const existing = await GetControlRequest("restart")
    if (existing) {
        if (!await ControlRequestDone(existing)) { return fail(res, 409, `a restart is in progress or scheduled: ${existing.id} (${existing.at})`) }
        await ClearControlRequest(existing)
    }
    const tasks = (await LiveTasks()).map(t => t.task)
    const placed = await PutControlRequest({ kind: "restart", at: new Date().toISOString(), timeout_sec: timeoutSec as number, force: body.force === true, tasks })
    if (!placed) { return fail(res, 409, "another restart was placed first") }
    console.log("[CONTROL]", `restart ${placed.id} was requested over HTTP (tasks: ${tasks.length})`)
    return res.status(202).json({ result: true, id: placed.id, tasks })
}

/** Shape of a layer id (UID). It becomes a segment of the cache location, so anything else is rejected */
const LAYER_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** body: { tenant?: string (all tenants when omitted), layer_id?: string (needs tenant; the whole tenant when omitted) } */
export const ControlCacheClearHandler = async (req: Request, res: Response) => {
    if (!allowed(req)) { return res.status(401).end() }
    if (!RedisValidConfig()) { return fail(res, 503, "no redis config; cache clear is delivered to each task via Redis") }
    const body = (req.body ?? {}) as { tenant?: unknown, layer_id?: unknown }
    const tenant = _.isNil(body.tenant) ? null : body.tenant
    const layerId = _.isNil(body.layer_id) ? null : body.layer_id
    if (tenant !== null && (typeof tenant !== "string" || (tenant !== DEFAULT_TENANT && !LoadServers().has(tenant)))) {
        return fail(res, 404, "unknown tenant")
    }
    if (layerId !== null) {
        if (tenant === null) { return fail(res, 400, "layer_id needs tenant") }
        if (typeof layerId !== "string" || !LAYER_ID_RE.test(layerId)) { return fail(res, 400, "invalid layer_id") }
    }
    const { id, delivered } = await PublishCacheClear(tenant as string | null, layerId as string | null)
    return res.status(202).json({ result: true, id, delivered })
}
