import { RequestParams } from "@src/app"
import { ServiceDef } from "@src/router"
import { ResponseApiError, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { ERRORS_LIST_DEFAULT, ERRORS_LIST_MAX, IsErrorsSince, ListTileServerErrors } from "@src/manager/error_report"

/**
 * `GET /errors?since=&limit=` (Bearer): the tile server's error records after since (the previous response's next), in order of occurrence.
 * The response is `{ result, rows: [{ payload, count, first_at, last_at }], next }`. The API collects them in a periodic task into its own
 * records. SECURITY (tenant isolation): with a v1 tenant's key, only that tenant's records. Not open to guests, so serve-only mode has no
 * such endpoint (404)
 */
const ErrorsService = () => {
    const get_index: ServiceDef = async (params: RequestParams) => {
        if ((params.path ?? []).length) { return ResponseStatusCode(404) }
        const q = params.queryString ?? {}
        const since = q.since === undefined || q.since === "" ? null : q.since
        if (since !== null && !IsErrorsSince(since)) {
            return ResponseApiError({ statusCode: 400, position: "ERRORS", reason: "invalid_since" })
        }
        const n = Number(q.limit ?? ERRORS_LIST_DEFAULT)
        const limit = Number.isInteger(n) && n > 0 ? Math.min(n, ERRORS_LIST_MAX) : ERRORS_LIST_DEFAULT
        const { rows, next } = await ListTileServerErrors(since, limit)
        const res = ResponseJson({ rows })
        return { ...res, body: { ...(res.body as object), next } }
    }
    return { get_index }
}

export default ErrorsService
