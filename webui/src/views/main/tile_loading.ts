import * as maplibregl from "maplibre-gl"
import { AJAXError, type LayerSpecification, type SourceSpecification } from "maplibre-gl"
import { ForgetTileToken, WithTileToken } from "./tile_token"

// Counts loads of kazamap tiles (/tiles/ of the tile-server) and draws a placeholder over tiles that are loading.
// - A tile URL becomes kzt://<absolute URL> (kazamapTileUrl in map_utils) and is fetched inside the protocol. MapLibre internals are not touched.
// - Counting is per request (not per URL). A request is removed when it arrives, fails or is aborted (left the screen, source removed).
//   Even if aborted, the tile-server keeps building the tile, so it is fast the next time.
// - The map (MapView) picks only requests matching the URL shape of its own source, turns the z/x/y extents into GeoJSON and draws them as hatching on top.
//   Only tiles of the current zoom are drawn (floor(zoom) clamped to the source's minzoom..maxzoom; no hatching for the previous zoom in the middle of a zoom change, or for parents standing in for failures).
//   Loading hatching is drawn only for tiles taking longer than LOADING_SHOW_DELAY_MS (so tiles that arrive at once do not flicker).
// - A tile taking HEAVY_TILE_MS or longer is "heavy" and a failed tile is "failed"; both look different.
//   A failure is remembered per URL and kept until a request for the same URL starts (a refetch by map.refreshTiles) or arrives.
// - When a tile fails, MapLibre fetches the parent tiles to draw instead, one level at a time down to the source's minzoom (up to 10 levels),
//   on every update. kazamap is heavier at lower zooms, so while a tile the server could not build (500, 504) remains, requests for its parents
//   are not sent to the server but fail at once with the same status, and the parents are remembered as failed too (zooming out to that level shows the failed mark, which can be pressed to refetch).
//   On a refetch the failures below it are forgotten (ForgetFailedBelow; otherwise the refetch would be refused too).
//   Unreachable (0), 4xx, 502 and 503 (temporary trouble of the upstream, e.g. while the tile-server restarts) are not refused,
//   because fetching parents does not make the server do heavy builds. No time window is used (MapLibre fetches parents on every map update, so the chain would come back when the window ends).
// - fetch has the same shape as MapLibre's makeFetchRequest: a failure is an AJAXError (MapLibre treats 404 as an empty tile; status 0 is unreachable),
//   and the result carries Cache-Control, Expires and ETag (so refetching after expiry and ETag comparison keep working).
// - For non-public layers in strict mode, a token is added as ?t= before fetch (tile_token.ts). Failure marks and counting keep using the kzt:// URL.

/** Protocol prefix of kazamap tiles */
export const TILE_PROTOCOL_PREFIX = "kzt://"

/** Whether the URL is a kazamap tile URL (kzt://). */
export const isKazamapTileUrl = (url: string) => url.startsWith(TILE_PROTOCOL_PREFIX)

/** A tile that is loading (per request) */
export interface PendingTile {
    /** kzt:// URL (MapLibre has filled in {z}/{x}/{y}) */
    url: string
    /** Time the request was received (performance.now(); used to tell heavy tiles) */
    startedAt: number
}

/** A tile that failed (per URL) */
export interface FailedTile {
    /** kzt:// URL */
    url: string
    /** HTTP status (0 is unreachable; 404 means the tile-server has no such layer, so refetching will not help) */
    status: number
}

/** A remembered failure. It also holds the URL already split into parts for deciding whether to refuse a parent request (not re-split on every request). */
interface FailedEntry extends FailedTile {
    tile: TileParts | null
}

/** A tile taking longer than this is "heavy" (ms; provisional) */
export const HEAVY_TILE_MS = 5000
/** The loading hatching is drawn only for tiles taking longer than this (ms; so tiles that arrive at once do not flicker) */
export const LOADING_SHOW_DELAY_MS = 500
/** Statuses that make parent requests fail at once (the server could not build the tile, or timed out; parents are heavier, so fetching them would make the server build heavy tiles one after another) */
const PARENT_BLOCKING_STATUS = [500, 504]
const blocksParents = (f: FailedTile) => PARENT_BLOCKING_STATUS.includes(f.status)
/** Number of failures to remember (the oldest are dropped; failures of old URLs with an old ?v= remain too) */
const FAILED_MAX = 500

const pending = new Map<number, PendingTile>()
const failed = new Map<string, FailedEntry>()
let seq = 0
let snapshot: readonly PendingTile[] = []
let failedSnapshot: readonly FailedTile[] = []
const listeners = new Set<() => void>()
let frame = 0
let ticker = 0

// A single pan sends dozens of requests at once, so notification is limited to once per frame.
// While something is loading it also notifies every second (a tile turns "heavy", the elapsed seconds at the screen corner change).
const changed = () => {
    if (!frame) {
        frame = requestAnimationFrame(() => {
            frame = 0
            snapshot = [...pending.values()]
            failedSnapshot = [...failed.values()]
            listeners.forEach(l => l())
        })
    }
    if (pending.size && !ticker) {
        ticker = window.setInterval(() => {
            if (pending.size) {
                changed()
            } else {
                clearInterval(ticker)
                ticker = 0
            }
        }, 1000)
    }
}

/** Tiles that are loading (as of the last notification) */
export const PendingTiles = (): readonly PendingTile[] => snapshot

/** Tiles that failed (as of the last notification) */
export const FailedTiles = (): readonly FailedTile[] => failedSnapshot

/** Subscribes to changes of the loading tiles. The returned function unsubscribes. */
export const SubscribePendingTiles = (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => { listeners.delete(listener) }
}

/** Splits a tile-server tile URL (.../<layer_id>/{z}/{x}/{y}.pbf?...) into z/x/y and the rest */
const TILE_PATH = /^(.*)\/(\d+)\/(\d+)\/(\d+)(\.pbf(?:\?.*)?)$/
interface TileParts { rest: string, z: number, x: number, y: number }
const splitTileUrl = (url: string): TileParts | null => {
    const m = TILE_PATH.exec(url)
    return m ? { rest: `${m[1]}|${m[5]}`, z: Number(m[2]), x: Number(m[3]), y: Number(m[4]) } : null
}

/** Whether child is a tile under parent (same layer, same ?v=, inside it at a higher zoom) */
const isBelow = (child: TileParts | null, parent: TileParts | null) =>
    !!child && !!parent && child.rest === parent.rest && child.z > parent.z
    && child.x >> (child.z - parent.z) === parent.x && child.y >> (child.z - parent.z) === parent.y

/** If url is a parent request of a failed tile, that failure (MapLibre fetches it to draw in its place) */
const failedChildOf = (url: string): FailedEntry | undefined => {
    const t = splitTileUrl(url)
    if (!t) { return undefined }
    for (const f of failed.values()) {
        if (blocksParents(f) && isBelow(f.tile, t)) { return f }
    }
    return undefined
}

/** Forgets the failures under the tile at url (call before refetching that tile; otherwise it would be refused as a parent request) */
export const ForgetFailedBelow = (url: string) => {
    const t = splitTileUrl(url)
    if (!t) { return }
    for (const f of [...failed.values()]) {
        if (isBelow(f.tile, t)) { failed.delete(f.url) }
    }
}

const fail = (url: string, status: number) => {
    failed.delete(url)
    failed.set(url, { url, status, tile: splitTileUrl(url) })
    if (failed.size > FAILED_MAX) { failed.delete(failed.keys().next().value!) }
}

maplibregl.addProtocol("kzt", async (params, abort) => {
    const url = params.url.slice(TILE_PROTOCOL_PREFIX.length)
    const child = failedChildOf(params.url)
    if (child) {
        fail(params.url, child.status)
        changed()
        throw new AJAXError(child.status, "parent of a failed tile", url, new Blob())
    }
    const id = ++seq
    pending.set(id, { url: params.url, startedAt: performance.now() })
    // When a refetch (map.refreshTiles) starts, the failure mark is cleared until it arrives or fails
    failed.delete(params.url)
    changed()
    // Notify when the wait is over so that the hatching appears (nothing changes if it already arrived)
    const show = window.setTimeout(() => { if (pending.has(id)) { changed() } }, LOADING_SHOW_DELAY_MS)
    try {
        let res: Response
        try {
            const get = (target: string) => fetch(target, {
                method: params.method ?? "GET",
                headers: params.headers,
                credentials: params.credentials,
                cache: params.cache,
                referrerPolicy: params.referrerPolicy,
                signal: abort.signal,
            })
            // For non-public layers in strict mode a token is added as ?t= (tile_token.ts). If the tile-server did not accept it (403: expired, key rotated),
            // the remembered token is dropped and asked for again, once
            const granted = await WithTileToken(url)
            res = await get(granted?.url ?? url)
            if (granted && res.status === 403) {
                ForgetTileToken(granted.layerId)
                const again = await WithTileToken(url)
                if (again) { res = await get(again.url) }
            }
        } catch (e) {
            // Aborts are rethrown as they are. Anything else (CORS, DNS, unreachable) is status 0, same as MapLibre
            if (abort.signal.aborted) { throw e }
            fail(params.url, 0)
            throw new AJAXError(0, e instanceof Error ? e.message : String(e), url, new Blob())
        }
        if (!res.ok) {
            fail(params.url, res.status)
            throw new AJAXError(res.status, res.statusText, url, await res.blob())
        }
        // 204 and an empty 200 also count as arrived (MapLibre treats an empty ArrayBuffer as a tile without contents)
        const data = await res.arrayBuffer().catch((e: unknown) => {
            if (!abort.signal.aborted) { fail(params.url, 0) }
            throw e
        })
        return {
            data,
            cacheControl: res.headers.get("Cache-Control"),
            expires: res.headers.get("Expires"),
            etag: res.headers.get("ETag") ?? undefined,
        }
    } finally {
        clearTimeout(show)
        pending.delete(id)
        changed()
    }
})

/** Makes a function that extracts z/x/y of a request URL from the tile URL template (with {z}/{x}/{y}). null if the URL does not match. */
export const TileUrlMatcher = (template: string): ((url: string) => { z: number, x: number, y: number } | null) => {
    const names: ("z" | "x" | "y")[] = []
    const pattern = template
        .split(/(\{[zxy]\})/)
        .map(part => {
            const m = /^\{([zxy])\}$/.exec(part)
            if (m) {
                names.push(m[1] as "z" | "x" | "y")
                return "(\\d+)"
            }
            return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        })
        .join("")
    const re = new RegExp(`^${pattern}$`)
    return url => {
        const m = re.exec(url)
        if (!m) { return null }
        const out = { z: 0, x: 0, y: 0 }
        names.forEach((n, i) => { out[n] = Number(m[i + 1]) })
        return out
    }
}

/** Extent of a tile (lon/lat; the north edge is the top of Web Mercator) */
const tileBounds = (z: number, x: number, y: number): [number, number, number, number] => {
    const n = 2 ** z
    const lng = (i: number) => i / n * 360 - 180
    const lat = (j: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * j / n))) * 180 / Math.PI
    return [lng(x), lat(y + 1), lng(x + 1), lat(y)]
}

/** id of the source and layer of the placeholder for loading tiles */
export const LOADING_SOURCE_ID = "kazamap:loading"
/** The placeholder fill (pressing a failure mark refetches; MapView handles clicks on this layer) */
export const LOADING_LAYER_ID = "kazamap:loading"
const LOADING_LINE_ID = "kazamap:loading:line"

/** State of the placeholder (properties.state of a feature) */
export type LoadingState = "loading" | "heavy" | "failed"
const LOADING_STATES: readonly LoadingState[] = ["loading", "heavy", "failed"]

/**
 * Prefix of the id of a hatching image (one image per state and color; made by setMissingStyleImageResolver of the map).
 * The color itself is in the id: when the theme color changes the id changes and the image is made again (keying by light/dark only would keep an old image when the color changes within the same one).
 */
export const LOADING_PATTERN_PREFIX = "kazamap:loading:"
const loadingPatternId = (state: LoadingState, color: string) => `${LOADING_PATTERN_PREFIX}${state}:${color}`
/** Extracts the state and color from a hatching image id (null if it is not a placeholder image) */
export const LoadingPatternOf = (id: string): { state: LoadingState, color: string } | null => {
    if (!id.startsWith(LOADING_PATTERN_PREFIX)) { return null }
    const rest = id.slice(LOADING_PATTERN_PREFIX.length)
    const sep = rest.indexOf(":")
    const state = rest.slice(0, sep) as LoadingState
    return sep > 0 && LOADING_STATES.includes(state) ? { state, color: rest.slice(sep + 1) } : null
}

/** Source of the map that draws the placeholder (the vector source of kazamap tiles; minzoom / maxzoom are needed to decide the tiles of the current zoom) */
export interface LoadingSource {
    id: string
    match: ReturnType<typeof TileUrlMatcher>
    minzoom: number
    maxzoom: number
}

/** A failed tile (what to refetch) */
export interface FailedTarget {
    /** kzt:// URL */
    url: string
    source: string
    z: number
    x: number
    y: number
    status: number
}

/** Summary shown at the screen corner (only tiles of the current zoom) */
export interface LoadingSummary {
    /** Number of heavy tiles and the elapsed seconds of the longest one */
    heavy: number
    heavySeconds: number
    failed: FailedTarget[]
    /** Tiles that are loading (z/x/y per source; used as numerator and denominator of the progress bar) */
    loading: string[]
}

/** z of the tiles MapLibre draws at the current zoom (floor(zoom) for 512px vector tiles, clamped to the source's range; low zooms far away on a tilted map are ignored) */
const coveringZoom = (zoom: number, s: LoadingSource) => Math.min(Math.max(Math.floor(zoom), s.minzoom), s.maxzoom)

const tilePolygon = (z: number, x: number, y: number): GeoJSON.Polygon => {
    const [w, s, e, n] = tileBounds(z, x, y)
    return { type: "Polygon", coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] }
}

/**
 * Extents of loading and failed tiles (those matching any of sources, only at the current zoom; the same z/x/y is merged into one).
 * A failed tile also gets a point (the tile center) for the mark's text.
 * key is the sequence of z/x/y and state (no setData is needed if it is the same as before, since changes of other maps' tiles also notify).
 */
export const LoadingFeatures = (
    tiles: readonly PendingTile[], failures: readonly FailedTile[], sources: readonly LoadingSource[], zoom: number, now: number,
): { data: GeoJSON.FeatureCollection, key: string, summary: LoadingSummary } => {
    const summary: LoadingSummary = { heavy: 0, heavySeconds: 0, failed: [], loading: [] }
    const locate = (url: string) => {
        for (const s of sources) {
            const zxy = s.match(url)
            if (zxy && zxy.z === coveringZoom(zoom, s)) { return { source: s.id, ...zxy } }
        }
        return null
    }
    // z/x/y -> state (if two sources fetch the same z/x/y, the heavier one; loading comes before failed)
    const shown = new Map<string, { z: number, x: number, y: number, state: LoadingState, source: string, url?: string }>()
    for (const t of tiles) {
        const at = locate(t.url)
        if (!at) { continue }
        const elapsed = now - t.startedAt
        const state: LoadingState = elapsed >= HEAVY_TILE_MS ? "heavy" : "loading"
        if (state === "heavy") {
            summary.heavy += 1
            summary.heavySeconds = Math.max(summary.heavySeconds, Math.floor(elapsed / 1000))
        }
        const key = `${at.z}/${at.x}/${at.y}`
        summary.loading.push(`${at.source}/${key}`)
        // Tiles that have just started are not drawn (but they count toward the progress)
        if (elapsed < LOADING_SHOW_DELAY_MS) { continue }
        if (shown.get(key)?.state !== "heavy") { shown.set(key, { ...at, state }) }
    }
    for (const f of failures) {
        const at = locate(f.url)
        if (!at) { continue }
        summary.failed.push({ ...at, url: f.url, status: f.status })
        const key = `${at.z}/${at.x}/${at.y}`
        if (!shown.has(key)) { shown.set(key, { ...at, url: f.url, state: "failed" }) }
    }
    // A failure is refetched when pressed (it carries the source and z/x/y)
    const features = [...shown].map(([key, t]): GeoJSON.Feature => ({
        type: "Feature",
        properties: t.state === "failed" ? { key, state: t.state, source: t.source, url: t.url, z: t.z, x: t.x, y: t.y } : { key, state: t.state },
        geometry: tilePolygon(t.z, t.x, t.y),
    }))
    return {
        data: { type: "FeatureCollection", features },
        key: [...shown].map(([k, t]) => `${k}:${t.state}`).join(","),
        summary,
    }
}

/** An empty feature collection (the placeholder data when nothing is loading). */
export const EMPTY_LOADING: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: [] }

/** Colors of the placeholder (from the theme; also put into the hatching image id) */
export type LoadingColors = Record<LoadingState, string>

/**
 * Source and layers of the placeholder (stacked on top of the style). MapView brings data up to date with setData and transformStyle.
 * - Loading is hatching; heavy is thicker, darker hatching plus an outline (both colors.loading / heavy); failed is cross-hatching plus an outline (the error color).
 *   Fill and outline are translucent (LOADING_OPACITY).
 * - No text is put on the map for a failure: at low zooms the tile center falls outside the screen, and when zoomed in there would be one per tile.
 *   The explanation is the notice at the bottom edge (MapView).
 */
export const loadingStyle = (colors: LoadingColors): { source: SourceSpecification, layers: LayerSpecification[] } => ({
    source: { type: "geojson", data: EMPTY_LOADING },
    layers: [
        {
            id: LOADING_LAYER_ID,
            type: "fill",
            source: LOADING_SOURCE_ID,
            paint: {
                "fill-pattern": ["match", ["get", "state"],
                    "heavy", loadingPatternId("heavy", colors.heavy),
                    "failed", loadingPatternId("failed", colors.failed),
                    loadingPatternId("loading", colors.loading)],
                // Translucent, so the layers below (neighboring tiles that arrived, the basemap) show through
                "fill-opacity": LOADING_OPACITY,
            },
        },
        {
            id: LOADING_LINE_ID,
            type: "line",
            source: LOADING_SOURCE_ID,
            filter: ["in", ["get", "state"], ["literal", ["heavy", "failed"]]],
            paint: {
                "line-color": ["match", ["get", "state"], "failed", colors.failed, colors.heavy],
                "line-width": 1.5,
                "line-opacity": LOADING_OPACITY,
            },
        },
    ],
})

/** Opacity of the placeholder (fill and outline) */
const LOADING_OPACITY = 0.5

/** Look of the hatching per state (heavy: thicker lines and a darker ground; failed: crossed) */
const PATTERN_LOOKS: Record<LoadingState, { ground: number, line: number, width: number, cross: boolean }> = {
    loading: { ground: 0.15, line: 0.5, width: 1.5, cross: false },
    heavy: { ground: 0.25, line: 0.8, width: 2.5, cross: false },
    failed: { ground: 0.15, line: 0.7, width: 1.5, cross: true },
}

/** The hatching image (repeats a 12px square: 45 degree lines on a pale ground of color; failed also draws lines in the other direction) */
export const LoadingPattern = (state: LoadingState, color: string, pixelRatio: number): ImageData | null => {
    const look = PATTERN_LOOKS[state]
    const size = Math.round(12 * pixelRatio)
    const canvas = document.createElement("canvas")
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext("2d")
    if (!ctx) { return null }
    ctx.fillStyle = color
    ctx.globalAlpha = look.ground
    ctx.fillRect(0, 0, size, size)
    ctx.globalAlpha = look.line
    ctx.strokeStyle = color
    ctx.lineWidth = look.width * pixelRatio
    // Draw three lines, shifted by one tile each, from bottom-left to top-right so that they join the neighboring images
    ctx.beginPath()
    for (const k of [-1, 0, 1]) {
        ctx.moveTo(k * size, size)
        ctx.lineTo(k * size + size, 0)
        if (look.cross) {
            ctx.moveTo(k * size, 0)
            ctx.lineTo(k * size + size, size)
        }
    }
    ctx.stroke()
    return ctx.getImageData(0, 0, size, size)
}
