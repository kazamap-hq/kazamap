import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseApiError, ResponseJson } from "@src/manager/api_gateway"
import { GeocodeTree, SEARCH_QUERY_MAX, SearchOutline, SearchPlaces } from "@src/manager/geocode_search"

/**
 * Map search box.
 *
 * - GET /geocode/search?q=...&locale=&lng=&lat=: looks up candidates by address, place name or latitude/longitude (degrees-minutes-seconds too). The response is { rows: GeocodeSearchResult[] (at most 10) }.
 *   q is 1 to SEARCH_QUERY_MAX characters (empty or too long is 400 invalid_query). locale is the language of names (the ja_JP shape; other shapes are ignored).
 *   lng and lat are the map center (an input for a bonus in the second-stage ordering; non-numbers are 400; not used for ordering yet).
 * - Authentication required (anyone signed in). Address reference data (ABR etc.) is read with the viewer's effective role (same as import). Region masters are read with the api connection.
 *   Addresses are never sent outside. Cache-Control: no-store (the input is an address and the user's location, so it must not enter a shared cache)
 */

const POSITION = "GEOCODE"
const LOCALE_RE = /^[A-Za-z]{2,3}(_[A-Za-z0-9]{2,4})?$/

const num = (v: unknown): number | null => {
    if (v === undefined || v === "") { return null }
    const n = Number(v)
    return Number.isFinite(n) ? n : NaN
}

const GeocodeService = (): ServiceType => {
    const get_search: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const qs = params.queryString ?? {}
            const q = typeof qs.q === "string" ? qs.q.trim() : ""
            if (!q || q.length > SEARCH_QUERY_MAX) { return { ...ResponseApiError({ position: POSITION, reason: "invalid_query" }), statusCode: 400 } }
            const lng = num(qs.lng)
            const lat = num(qs.lat)
            if (Number.isNaN(lng) || Number.isNaN(lat) || (lng === null) !== (lat === null) || (lat !== null && Math.abs(lat) > 90)) {
                return { ...ResponseApiError({ position: POSITION, reason: "invalid_center" }), statusCode: 400 }
            }
            const locale = typeof qs.locale === "string" && LOCALE_RE.test(qs.locale) ? qs.locale : undefined
            const rows = await SearchPlaces(q, {
                locale, center: lng !== null && lat !== null ? { lng, lat } : undefined,
            })
            const res = ResponseJson({ rows })
            return { ...res, headers: { ...res.headers, "Cache-Control": "no-store" } }
        },
        { role: "user" },
    ]

    // GET /geocode/outline?master=&level=&code=: outline of the master region chosen in search (a simplified shape; geometry: null when absent)
    const get_outline: ServiceDef = [
        async (params: RequestParams) => {
            const qs = params.queryString ?? {}
            const [master, level, code] = ["master", "level", "code"].map(k => typeof qs[k] === "string" ? (qs[k] as string).trim() : "")
            if (!master || !level || !code || [master, level, code].some(v => v.length > 64)) {
                return { ...ResponseApiError({ position: POSITION, reason: "invalid_place" }), statusCode: 400 }
            }
            const res = ResponseJson({ geometry: await SearchOutline(master, level, code) })
            return { ...res, headers: { ...res.headers, "Cache-Control": "private, max-age=3600" } }
        },
        { role: "user" },
    ]

    // GET /geocode/tree?master=&code=&q=: browsing from the upper levels down (the tree dialog of the search box).
    // Without master and code, the top level (prefectures, states); with them, the level under that row (for Japan, built town blocks under municipalities and wards when built). q narrows by substring of own name
    const get_tree: ServiceDef = [
        async (params: RequestParams) => {
            const qs = params.queryString ?? {}
            const str = (k: string) => typeof qs[k] === "string" ? (qs[k] as string).trim() : ""
            const master = str("master")
            const code = str("code")
            const q = str("q")
            if (master.length > 64 || code.length > 64 || q.length > SEARCH_QUERY_MAX || (code && !master)) {
                return { ...ResponseApiError({ position: POSITION, reason: "invalid_place" }), statusCode: 400 }
            }
            const locale = LOCALE_RE.test(str("locale")) ? str("locale") : ""
            const res = ResponseJson(await GeocodeTree(master || null, code || null, q, locale))
            return { ...res, headers: { ...res.headers, "Cache-Control": "private, max-age=60" } }
        },
        { role: "user" },
    ]

    return { get_search, get_outline, get_tree }
}

export default GeocodeService
