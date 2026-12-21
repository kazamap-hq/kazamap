import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { SearchShareCandidates } from "@src/manager/shares"

/**
 * Helpers for sharing maps and layers. Sharing itself is at /maps/:uid/share and /layers/:uid/share.
 *
 * - GET /shares/users?q=: candidates to share with (part of a name or email address, 2+ characters, up to 10;
 *   disabled users and the caller are left out).
 *   SECURITY (sharing, user enumeration): any signed-in user can call this, so it returns only uid, name and email
 *   (ShareUserCandidate[]) and never the full user list. When changing: keep the minimum query length and the result limit.
 */
const SharesService = (): ServiceType => {

    const get_users: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (params.path?.length) { return ResponseStatusCode(404) }
            return ResponseJson(await SearchShareCandidates(params.queryString?.q, event.userInfo?.user?.uid))
        },
        { role: "user" },
    ]

    return { get_users }
}

export default SharesService
