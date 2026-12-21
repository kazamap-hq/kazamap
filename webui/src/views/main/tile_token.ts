import { API_BASE_URL } from "@_manager/api"
import axios from "axios"
import type { TileTokenResponse } from "kazamap-shared/types/layers"

// SECURITY (tile access tokens): permissions attached to the tiles of non-public layers in strict mode. They are issued by the api (POST /tile_tokens).
// When changing: tokens must stay per layer_id, must expire, and must never be sent for layers the user was not granted.
// - When fetching a kazamap tile (kzt://, see tile_loading.ts), the token for the layer_id in the URL is added as ?t=. MapLibre's transformRequest
//   is synchronous and cannot wait for a token. Every tile goes through the kzt:// protocol, so the wait and the attaching happen there (no map can forget it).
// - A token is remembered per layer and fetched again once REFRESH_MARGIN_SECONDS before its expiry (exp) has passed (for a token with little
//   time left: once half of the remaining time has passed). exp is on the api's clock, so the time left is measured from the Date header of the response
//   and put on the local clock (so a skewed browser clock does not keep asking).
//   layer_ids asked for at the same time are requested together in one call (up to 200 per call).
// - A layer_id that was refused (absent from tokens) is also remembered until the same expiry, and its tiles are fetched without a token
//   (public ones show, private ones get 403). Newly shared or published layers are reflected after the expiry. Switching the role reloads the whole screen, which clears the memory.
// - With required: false (simple mode, or the api has no signing key) no request is made for NOT_REQUIRED_RECHECK_MS (tiles are fetched without a token).
// - The public link screen (no sign-in) does not ask (SetTileTokensEnabled(false); the layers it shows are public).

/** Fetch again once this long before the expiry has passed (so the token does not expire while tiles are being fetched) */
const REFRESH_MARGIN_SECONDS = 60
/** Time until asking again after required: false (simple and strict mode do not change while running, so this is long) */
const NOT_REQUIRED_RECHECK_MS = 10 * 60 * 1000
/** Time until asking again after a failed request (so that retrying a failed tile does not ask every time) */
const FAILED_RETRY_MS = 10 * 1000
/** After the first request, wait this long and request together the layer_ids asked for in the meantime */
const BATCH_WAIT_MS = 20
/** Number of layer_ids per request (the api's limit) */
const BATCH_MAX = 200
/** Shape of a tile-server layer_id (LAYER_ID_PATTERN). Taken from the tile URL /<layer_id>/<z>/<x>/<y>.pbf */
const TILE_PATH_PATTERN = /\/([A-Za-z0-9_-]{1,40})\/\d+\/\d+\/\d+\.pbf$/

interface Entry {
    /** The token (null for a layer that was refused) */
    token: string | null
    /** Used until this time (ms of Date.now()); asked again after it */
    refreshAt: number
}

let enabled = true
const entries = new Map<string, Entry>()
/** layer_ids to ask for next, with the callbacks waiting for the result */
let queued = new Map<string, ((token: string | null) => void)[]>()
let flushing = false
/** No requests until this time (ms): after required: false or a failure */
let pausedUntil = 0

/** Whether to ask for tokens (false on the public link screen) */
export const SetTileTokensEnabled = (value: boolean) => { enabled = value }

/** layer_id of a tile URL (with kzt:// removed). null if it does not match the pattern. */
export const TileLayerIdOf = (url: string): string | null => {
    try {
        return TILE_PATH_PATTERN.exec(new URL(url).pathname)?.[1] ?? null
    } catch {
        return null
    }
}

const fresh = (e: Entry | undefined): e is Entry => !!e && e.refreshAt > Date.now()

/** Time to ask again (local clock). Time left = exp - the response's Date (or the local clock if absent). The later of: time left minus REFRESH_MARGIN_SECONDS, or half of the time left. */
const refreshAtOf = (exp: number, date: string | undefined): number => {
    const now = Date.now()
    const serverNow = date ? Date.parse(date) : NaN
    const remaining = exp * 1000 - (Number.isNaN(serverNow) ? now : serverNow)
    return now + Math.max(remaining - REFRESH_MARGIN_SECONDS * 1000, remaining / 2)
}

const settle = (ids: string[], value: (id: string) => string | null, batch: Map<string, ((token: string | null) => void)[]>) => {
    for (const id of ids) {
        for (const resolve of batch.get(id) ?? []) { resolve(value(id)) }
    }
}

const flush = async () => {
    if (flushing) { return }
    flushing = true
    try {
        while (queued.size) {
            const batch = queued
            queued = new Map()
            const ids = [...batch.keys()]
            for (let i = 0; i < ids.length; i += BATCH_MAX) {
                const chunk = ids.slice(i, i + BATCH_MAX)
                try {
                    const res = await axios.post<{ rows?: TileTokenResponse[] }>("tile_tokens", { layer_ids: chunk }, { baseURL: API_BASE_URL, withCredentials: true })
                    const body = res.data.rows?.[0]
                    if (!body?.required || body.exp === null) {
                        pausedUntil = Date.now() + NOT_REQUIRED_RECHECK_MS
                        settle(chunk, () => null, batch)
                        continue
                    }
                    const refreshAt = refreshAtOf(body.exp, res.headers.date as string | undefined)
                    for (const id of chunk) { entries.set(id, { token: body.tokens[id] ?? null, refreshAt }) }
                    settle(chunk, id => body.tokens[id] ?? null, batch)
                } catch (e) {
                    // If the request fails, tiles are fetched without a token (public ones show; private ones get 403 from the tile-server and a failed tile can be pressed to retry)
                    console.warn("[TILE_TOKEN]", "request failed", e)
                    pausedUntil = Date.now() + FAILED_RETRY_MS
                    settle(chunk, () => null, batch)
                }
            }
        }
    } finally {
        flushing = false
    }
}

/** Token of a layer_id (null if there is none, not asked, or the request failed). Ones asked for at the same time are requested together. */
export const TileTokenOf = (layerId: string): Promise<string | null> => {
    if (!enabled) { return Promise.resolve(null) }
    const e = entries.get(layerId)
    if (fresh(e)) { return Promise.resolve(e.token) }
    if (Date.now() < pausedUntil) { return Promise.resolve(null) }
    return new Promise(resolve => {
        const waiting = queued.get(layerId)
        if (waiting) {
            waiting.push(resolve)
            return
        }
        queued.set(layerId, [resolve])
        // Gather the layer_ids of tiles asked for in a row (requests from MapLibre's worker arrive one tile per task, so wait a little)
        if (queued.size === 1) { setTimeout(() => void flush(), BATCH_WAIT_MS) }
    })
}

/** Drops the remembered token of a layer_id (the tile-server did not accept it: expired, key rotated, etc.). It is asked for again next time. */
export const ForgetTileToken = (layerId: string) => {
    entries.delete(layerId)
}

/** Adds the token to a tile URL (null if it is not added or cannot be added) */
export const WithTileToken = async (url: string): Promise<{ url: string, layerId: string } | null> => {
    const layerId = TileLayerIdOf(url)
    if (!layerId) { return null }
    const token = await TileTokenOf(layerId)
    if (!token) { return null }
    const u = new URL(url)
    u.searchParams.set("t", token)
    return { url: u.toString(), layerId }
}
