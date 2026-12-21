import { NextFunction, Request, Response } from "express"

/**
 * SECURITY (CORS): adds CORS headers to the endpoints served without authentication (GET /tiles, /pmtiles, /cogs,
 * /basemaps/:id/latest.pmtiles, and the map images and features under GET /maps/:public_id/...; for v1, under /v1/<tenant>/),
 * so an exported style can be read from a web app on another origin (MapLibre GL JS and so on).
 * - `Access-Control-Allow-Origin: *`. Credentials are not allowed, so no cookies are sent (the contents are public anyway)
 * - PMTiles and COG are read with Range, so the preflight (OPTIONS) allows Range and exposes Content-Range, ETag and so on
 * - Placed before the authentication and version gates: a preflight carries no credentials, and the gates' 401 and 503 also get
 *   the headers so the reader can see the reason
 * - Under /maps only the image (`/:z/:x/:y[@2x].png|webp`) and feature (`/features`, `/:z/:x/:y/features`) paths. When changing:
 *   never add the management endpoints under the same /maps (PUT, DELETE, info, seed, export, jobs), so that even a keyless
 *   tile server cannot be read from a page on another origin
 * Environments that do not want the headers remove them upstream (reverse proxy, CDN).
 */
const PUBLIC_PATH_RE = /^\/(?:v1\/[^/]+\/)?(?:(?:tiles|pmtiles|cogs)\/|basemaps\/[^/]+\/latest\.pmtiles$)/
const MAP_PUBLIC_PATH_RE = /^\/(?:v1\/[^/]+\/)?maps\/[^/]+\/(?:features|\d+\/\d+\/\d+(?:@\d+x)?\.(?:png|webp)|\d+\/\d+\/\d+\/features)$/

const CorsGateway = (req: Request, res: Response, next: NextFunction) => {
    const isPublic = PUBLIC_PATH_RE.test(req.path) || (["GET", "HEAD", "OPTIONS"].includes(req.method) && MAP_PUBLIC_PATH_RE.test(req.path))
    if (!isPublic) { return next() }
    res.set({
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Range, Content-Length, Accept-Ranges, ETag, Last-Modified, Cache-Control",
    })
    if (req.method !== "OPTIONS") { return next() }
    res.set({
        "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
        "Access-Control-Allow-Headers": "Range, If-Range, If-Match, If-None-Match, If-Modified-Since, Cache-Control",
        "Access-Control-Max-Age": "86400",
    })
    return res.status(204).end()
}

export default CorsGateway
