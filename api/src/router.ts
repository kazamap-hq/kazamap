import { Response } from "express";
import { RequestEvent, RequestParams } from "./app";
import _ from "ansuko";
import { Services } from "./service";
import { ExpressResponse, ResponseData } from "./manager/api_gateway";
import { UserRow } from "./manager/db.types";
import { AnyObject, Nil } from "kazamap-shared/types"
import { RefreshUserRole } from "./gateway/auth";
import { USER_DISABLED } from "kazamap-shared/types/auth"
import { ErrorReportRefOf, RecordServerError } from "./manager/error_report"
import { GetSqlMode } from "kazamap-shared/helpers/db"

// Routes /<service>/<name> to the service function "<method>_<name>" (or "<method>_index"), and applies the per-endpoint
// guards: guest, admin role, API key restrictions, password change required and missing pg_role.
export type ServiceFunc = (params: RequestParams, event: RequestEvent) => ResponseData | Promise<ResponseData>
export type HandleResponseRequestParams = RequestParams & { response: Response }
export type HandleResponseServiceFunc = (params: HandleResponseRequestParams, event: RequestEvent) => void | Promise<void>
export interface ServiceOptions {
    allowGuest?: boolean
    /**
     * SECURITY (authorization): true returns 403 for API key requests (`Authorization: Bearer kz_...`). They pass by default
     * (a key has its owner's privileges). Set only on endpoints a leaked key must not be able to widen, such as issuing and revoking keys.
     */
    denyApiKey?: boolean
    /**
     * true means PUT, POST, DELETE and PATCH are not treated as write endpoints (they only read, inspect or store drafts, and change
     * neither user data nor kazamap definitions). In strict mode the router returns 403 for write endpoints called with an API key that
     * does not allow writes (sql_write of user_api_keys not set).
     * SECURITY (authorization): closed by default, so forgetting this flag fails as "the key cannot write". Not needed for GET and HEAD.
     */
    readOnly?: boolean
    enableSubPath?: boolean
    role?: UserRow["role"]
    /**
     * true skips re-reading role / pg_role from users_live before running (the session values are used as they are).
     * By default they are re-read (also for allowGuest, when signed in). Set only on endpoints that do not depend on the user's role,
     * such as signing in itself or setup.
     */
    disableCheckRole?: boolean
    handleResponse?: false
}
export interface HandleResponseServiceOptions extends Omit<ServiceOptions, "handleResponse"> {
    handleResponse: true
}
export type ServiceDef = ServiceFunc | [ServiceFunc, ServiceOptions]
export type HandleResponseServiceDef = [HandleResponseServiceFunc, HandleResponseServiceOptions]
export type ServiceType = AnyObject<ServiceDef | HandleResponseServiceDef>


/**
 * Endpoints usable while a password change is required (function names per service). Only the listed ones in /auth
 * (me, sign out, password, sign-in flows).
 * SECURITY (authentication): issuing API keys (post_api_key) and the like only after the change, so someone who learned the temporary
 * password cannot create a key and keep access without changing it. When changing: do not add endpoints that create credentials.
 */
const PASSWORD_CHANGE_ALLOWED_METHODS: Record<string, string[]> = {
    auth: ["get_me", "post_logout", "get_password", "post_password", "get_providers", "get_provider", "get_login", "get_callback", "post_firebase", "post_signin", "post_admin_signin"],
}
/**
 * Services usable when the pg_role does not exist in PG. Admins also get /system and /users, so they can open the screens and see
 * the user list (whose role is missing). In /system, privileges (which uses the effective role) returns 403 itself.
 */
const PG_ROLE_MISSING_ALLOWED_SERVICES = ["auth"]
const PG_ROLE_MISSING_ADMIN_ALLOWED_SERVICES = ["auth", "system", "users"]

/** Methods treated as write endpoints (excluded by readOnly in ServiceOptions) */
const WRITE_METHODS = ["PUT", "POST", "DELETE", "PATCH"]

/**
 * SECURITY (authorization): whether a write endpoint was called with an API key that does not allow writes. Strict mode only
 * (enforcement is strict mode only; in simple mode a key acts like its owner). The key's flag is sql_write of user_api_keys,
 * the same flag as query tab writes.
 */
export const ApiKeyWriteDenied = (req: RequestEvent, opts: ServiceOptions | Nil): boolean =>
    !!req.userInfo?.user?.isApi && req.userInfo.user.apiKeySqlWrite !== true && GetSqlMode() === "strict"
    && WRITE_METHODS.includes(req.method) && !(opts?.readOnly ?? false)

const AppRouter = async (req: RequestEvent, res: Response) => {
 
    // HEAD and PATCH are for resumable uploads (tus; head_uploads / patch_uploads in service/imports.ts). Services without them still get 404
    if (!["GET", "POST", "PUT", "DELETE", "HEAD", "PATCH"].includes(req.method)) {
        return res.status(404).end()
    }

    const path = req.path.split("/").notFilter(_.isEmpty)
    if (_.isEmpty(path)) { return res.status(404).end() }
    const path1 = path.shift()!
    if (!Services[path1]) { return res.status(404).end() }
    const service = Services[path1]
    
    const path2 = path[0]
    const methodNames: string[] = [`${req.method.toLowerCase()}_index`]
    if (path2) {
        methodNames.unshift(`${req.method.toLowerCase()}_${path2}`)
    }

    let methodName: string | null = null
    let resolvedMethod: ServiceFunc | null = null
    let responseStatus = 404
    let isHandleResponse = false
    let roleChecked = false
    for (const m of methodNames) {
        methodName = m
        const def = service[m]
        if (!def) { continue }

        const [fn, opts] = _.castArray(def as ServiceDef) as [ServiceFunc, ServiceOptions | Nil]
        const enableSubPath = opts?.enableSubPath ?? false
        const allowGuest = opts?.allowGuest ?? false
        const role = opts?.role ?? "user"

        // Before the role checks, bring role / pg_role up to date with users_live (once per request)
        if (!(opts?.disableCheckRole ?? false) && !roleChecked) {
            roleChecked = true
            let refreshed: Awaited<ReturnType<typeof RefreshUserRole>>
            try {
                refreshed = await RefreshUserRole(req)
            } catch (e) {
                console.error("[Router]", "role check failed", e)
                return res.status(500).end()
            }
            // A session of a disabled user that was not deleted. 403 with the reason, so the web UI can show that an administrator disabled the account
            if (refreshed === "disabled") {
                return res.status(403).json({ result: false, position: "AUTH_GATEWAY", reason: USER_DISABLED })
            }
        }
        if ((req.userInfo?.user?.role ?? "guest") === "guest" && !allowGuest) {
            responseStatus = 401
            continue
        }
        if (!_.isEmpty(path.slice(1)) && !enableSubPath) {
            responseStatus = 404
            continue
        }
        if (role === "admin" && !["system", "admin"].includes(req.userInfo?.user?.role ?? "")) {
            responseStatus = 401
            continue
        }
        if ((opts?.denyApiKey ?? false) && req.userInfo?.user?.isApi) {
            return res.status(403).json({ result: false, position: "API_KEY_GATEWAY", reason: "api_key_not_allowed" })
        }
        if (ApiKeyWriteDenied(req, opts)) {
            return res.status(403).json({ result: false, position: "API_KEY_GATEWAY", reason: "api_key_write_not_allowed" })
        }
        resolvedMethod = fn
        isHandleResponse = opts?.handleResponse ?? false
        break
    }
    if (!resolvedMethod) {
        console.debug("[Router]", "don't resolved method", methodNames)
        return res.status(responseStatus ?? 404).end()
    }
    // Until the password is changed (password_change_required in users.properties), only the listed /auth endpoints (me, logout,
    // password change) can be used. The web UI switches to the change screen by position and reason of the 403 body (same shape as SETUP_GATEWAY)
    if (req.userInfo?.user?.passwordChangeRequired && !(PASSWORD_CHANGE_ALLOWED_METHODS[path1] ?? []).includes(methodName!)) {
        return res.status(403).json({ result: false, position: "PASSWORD_CHANGE_GATEWAY", reason: "password_change_required" })
    }
    // Everything running with a pg_role that does not exist in PG (dropped) fails with "role does not exist". 403 with the reason instead of 500
    if (req.userInfo?.user?.pgRoleMissing) {
        const allowed = ["system", "admin"].includes(req.userInfo.user.role) ? PG_ROLE_MISSING_ADMIN_ALLOWED_SERVICES : PG_ROLE_MISSING_ALLOWED_SERVICES
        if (!allowed.includes(path1)) {
            return res.status(403).json({ result: false, position: "PG_ROLE_GATEWAY", reason: "pg_role_missing" })
        }
    }
    if (methodName !== `${req.method.toLowerCase()}_index`) path.shift()
    
    const params = {
        path,
        data: req.body,
        files: req.files,
        queryString: req.query,
        headers: req.headers,
        url: req.url,
        response: isHandleResponse ? res: undefined
    } satisfies RequestParams

    // Whether a handleResponse handler called end. compression does not set writableEnded until writing finishes (after the gzip stream),
    // so checking writableEnded alone would warn about responses that did call end and end them again
    let endCalled = false
    if (isHandleResponse) {
        const end = res.end.bind(res) as (...args: unknown[]) => Response
        res.end = ((...args: unknown[]) => { endCalled = true; return end(...args) }) as Response["end"]
    }

    Promise.resolve(resolvedMethod(params, req))
        .then(response => {
            if (isHandleResponse) {
                if (!endCalled && !res.writableEnded) {
                    console.warn("[Router]", "Handle response method not call 'response.end' before return")
                    res.end()
                }
                return
            }
            ExpressResponse(res, response)
        })
        .catch(async e => {
            console.error("[Router]", "method fatal error", `${path1}/${methodName}`, e)
            // Local error record. Errors caused by the user's SQL or data are not recorded. The response carries the report number (report)
            const userUid = req.userInfo?.user?.uid ?? null
            const reportUid = await RecordServerError("api", e, userUid)
            const report = reportUid ? { report: await ErrorReportRefOf(reportUid, userUid) } : {}
            // Thrown after a handleResponse handler started writing (the status can no longer change)
            if (res.headersSent) {
                if (!res.writableEnded) { res.end() }
                return
            }
            const val = _.parseJSON(typeof e === "string" ? e : (e as any).message)
            if (val?.position === "DB_HELPER") {
                // SECURITY (error disclosure): untranslated PG errors do not return message, hint or position (they leak type, schema and
                // function names and values). The details are in the log above
                res.status(500).send({ position: val.position, reason: val.reason, code: val.code ?? null, ...report }).end()
            } else if (val && typeof val === "object" && !Array.isArray(val)) {
                res.status(500).send({ ...val, ...report }).end()
            } else if (val) {
                res.status(500).send(val).end()
            } else {
                // SECURITY (error disclosure): unknown exceptions (pg DatabaseError, TypeError, ...) are not returned (they leak pg's
                // severity, file, routine and detail, and table and role names). When changing: do not return e as it is, even when the error
                // could not be recorded (database down, an error in the user's SQL). The details are in the log above
                res.status(500).send({ result: false, position: "ROUTER", reason: "internal_error", ...report }).end()
            }
        })
}

export default AppRouter