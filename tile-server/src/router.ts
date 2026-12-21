import { Response } from "express"
import { RequestEvent, RequestParams } from "./app"
import _ from "ansuko"
import { Services } from "./service"
import { ExpressResponse, ResponseData } from "./manager/api_gateway"
import { AnyObject, Nil } from "kazamap-shared/types"
import { RunAsKeyless } from "./manager/request_auth"
import { RecordTileServerError } from "./manager/error_report"

export type ServiceFunc = (params: RequestParams, event: RequestEvent) => ResponseData | Promise<ResponseData>
export type HandleResponseRequestParams = RequestParams & { response: Response }
export type HandleResponseServiceFunc = (params: HandleResponseRequestParams, event: RequestEvent) => void | Promise<void>
export interface ServiceOptions {
    /** Passes without authentication (Bearer TILE_SERVER_API_KEY). For tile delivery (`GET /tiles/...`) */
    allowGuest?: boolean
    /**
     * SECURITY (SSRF): needs the key even with `TILE_SERVER_AUTH=none` (management endpoints without a key). For `/setup`, which can
     * replace the DB connection and so could make the tile server connect to any host as a stepping stone.
     */
    requireApiKey?: boolean
    enableSubPath?: boolean
    handleResponse?: false
}
export interface HandleResponseServiceOptions extends Omit<ServiceOptions, "handleResponse"> {
    handleResponse: true
}
export type ServiceDef = ServiceFunc | [ServiceFunc, ServiceOptions]
export type HandleResponseServiceDef = [HandleResponseServiceFunc, HandleResponseServiceOptions]
export type ServiceType = AnyObject<ServiceDef | HandleResponseServiceDef>

/**
 * The same ServiceDef pattern as the API's src/router.ts, extended to also handle "dynamic id -> fixed action name"
 * such as `/layers/:id/refresh`.
 * path1 is the service name (e.g. "layers"). Fixed action names are tried at two positions:
 *   - `${method}_${path[0]}` (like the API's `/sql/job/:job_id`: "fixed name -> dynamic id")
 *   - `${method}_${path[1]}` (like `/layers/:id/refresh`: "dynamic id -> fixed name")
 * Only the matched segment is consumed (`path[0]` for the former, `path[1]` for the latter), so in both cases the service gets
 * the remaining dynamic segments as `params.path` (`POST /layers/my-trees/refresh` matches `post_refresh`, consumes only `path[1]`,
 * and gives `params.path = ["my-trees"]`). If neither matches, it falls back to `${method}_index` and consumes nothing.
 * SECURITY (authentication): the 401 check runs on the first defined candidate; see the comment in the loop.
 */
export const CreateRouter = (services: AnyObject<ServiceType>) => (req: RequestEvent, res: Response) => {

    if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(req.method)) {
        return res.status(404).end()
    }

    const path = req.path.split("/").notFilter(_.isEmpty)
    if (_.isEmpty(path)) { return res.status(404).end() }
    const path1 = path.shift()!
    if (!services[path1]) { return res.status(404).end() }
    const service = services[path1]

    const method = req.method.toLowerCase()
    const indexMethodName = `${method}_index`
    const actionMethodName = path[0] ? `${method}_${path[0]}` : null
    const nestedActionMethodName = path[1] ? `${method}_${path[1]}` : null
    const methodNames = _.compact([actionMethodName, nestedActionMethodName, indexMethodName])

    let methodName: string | null = null
    let resolvedMethod: ServiceFunc | null = null
    let responseStatus = 404
    let isHandleResponse = false
    for (const m of methodNames) {
        methodName = m
        const def = service[m]
        if (!def) { continue }

        const [fn, opts] = _.castArray(def as ServiceDef) as [ServiceFunc, ServiceOptions | Nil]
        const enableSubPath = opts?.enableSubPath ?? false
        const allowGuest = opts?.allowGuest ?? false
        // SECURITY (authentication): endpoints with requireApiKey need the key even with auth none
        const keyless = !!req.keyless && !(opts?.requireApiKey ?? false)

        // SECURITY (authentication): a failed check ends the request with 401 without trying the other candidates (`*_index` and so on).
        // When changing: never fall through to the next candidate here, or removing requireApiKey from one endpoint could let a request
        // for another endpoint run as it (e.g. opening post_index would run POST /setup/revert as post_index).
        if (!req.authenticated && !allowGuest && !keyless) {
            return res.status(401).end()
        }
        // Whether there is a sub path is decided on the real remainder, without the matched segment.
        // Only for `nestedActionMethodName` (consumes `path[1]` as the fixed name) must `path[0]` (the dynamic parameter, passed through)
        // be left out of the remainder, so it looks at path.slice(2).
        // The others (`actionMethodName` and the `index` fallback) pass path[0] through as the dynamic parameter, so path.slice(1) is right.
        const remaining = m === nestedActionMethodName ? path.slice(2) : path.slice(1)
        if (!_.isEmpty(remaining) && !enableSubPath) {
            responseStatus = 404
            continue
        }
        resolvedMethod = fn
        isHandleResponse = opts?.handleResponse ?? false
        break
    }
    if (!resolvedMethod) {
        console.debug("[Router]", "don't resolved method", methodNames)
        return res.status(responseStatus ?? 404).end()
    }
    if (methodName === actionMethodName) {
        path.shift()
    } else if (methodName === nestedActionMethodName) {
        path.splice(1, 1)
    }

    const params = {
        path,
        data: req.body,
        queryString: req.query,
        headers: req.headers,
        url: req.url,
        response: isHandleResponse ? res : undefined
    } satisfies RequestParams

    // SECURITY (authentication): requests that sent no key run as keyless requests (jobs queued from them are flagged too)
    const fn = resolvedMethod
    Promise.resolve(req.authenticated ? fn(params, req) : RunAsKeyless(() => fn(params, req)))
        .then(response => {
            if (isHandleResponse) {
                if (!res.writableEnded) {
                    console.warn("[Router]", "Handle response method not call 'response.end' before return")
                    res.end()
                }
                return
            }
            ExpressResponse(res, response)
        })
        .catch(e => {
            console.error("[Router]", "method fatal error", `${path1}/${methodName}`, e)
            // Except those caused by the user's SQL or data, recorded in this request's tenant table (as in the API's router; not awaited)
            void RecordTileServerError(e, "response")
            const val = _.parseJSON(typeof e === "string" ? e : (e as any).message)
            if (val) {
                res.status(500).send(val).end()
            } else {
                // SECURITY (information leak): unknown exceptions return no message. pg messages contain table, column and role names,
                // and guests call the tile endpoints. The details are in the log above.
                res.status(500).send({ result: false, position: "ROUTER", reason: "internal_error" }).end()
            }
        })
}

/**
 * SECURITY (authorization): keeps only the endpoints open to guests (`allowGuest: true`) for serve-only mode (`TILE_SERVER_MODE=serve`).
 * The other endpoints are not mounted, so they return 404, not 401, without even revealing that they exist.
 */
export const GuestServices = (services: AnyObject<ServiceType>): AnyObject<ServiceType> => {
    const out: AnyObject<ServiceType> = {}
    for (const [name, service] of Object.entries(services)) {
        const guest = _.pickBy(service, def => !!(_.castArray(def as ServiceDef)[1] as ServiceOptions | undefined)?.allowGuest) as ServiceType
        if (!_.isEmpty(guest)) { out[name] = guest }
    }
    return out
}

/** Router for v0 (URLs without a prefix, the default tenant) */
const AppRouter = CreateRouter(Services)

/** Router for v0 and v1 in serve-only mode (only tiles, PMTiles and COG; the same endpoints for v0 and v1) */
export const GuestRouter = CreateRouter(GuestServices(_.omit(Services, ["setup"]) as AnyObject<ServiceType>))

/**
 * SECURITY (tenant isolation): router for `/v1/:tenant/...`. v0 without /setup (tenant settings live in servers.yaml; /setup is only for
 * the default tenant). The services are the same as v0; the DB and settings come from the tenant set wrapped by TenantGateway.
 */
export const V1Router = CreateRouter(_.omit(Services, ["setup"]) as AnyObject<ServiceType>)

export default AppRouter
