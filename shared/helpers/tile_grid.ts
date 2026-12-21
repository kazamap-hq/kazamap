/**
 * Web Mercator tile grid (same coordinate system as ST_TileEnvelope).
 * Shared by tile-server's enumeration (tile_enum.ts) and the web UI seed dialog's count estimate, so both count the same way
 */

import type { LonLatBoxes } from "./lonlat_box"

const WEB_MERCATOR_MAX_LAT = 85.0511

const lngLatToTile = (lng: number, lat: number, z: number): { x: number; y: number } => {
    const n = 2 ** z
    const latClamped = Math.max(Math.min(lat, WEB_MERCATOR_MAX_LAT), -WEB_MERCATOR_MAX_LAT)
    const x = Math.floor(((lng + 180) / 360) * n)
    const latRad = (latClamped * Math.PI) / 180
    const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    return { x: Math.min(Math.max(x, 0), n - 1), y: Math.min(Math.max(y, 0), n - 1) }
}

/**
 * The grid at zoom z that intersects an extent (1-2 boxes). xs is a list of west-to-east intervals (an extent crossing the antimeridian gives two: the east-end columns and the west-end columns.
 * At low zooms, overlapping or adjacent intervals are merged, so the same tile is not counted twice). y spans the north-south of all boxes
 */
export interface TileRange { xs: [number, number][], y0: number, y1: number }
export const TileRangeAt = (boxes: LonLatBoxes, z: number): TileRange => {
    const spans = boxes.map(([w, , e]) => [lngLatToTile(w, 0, z).x, lngLatToTile(e, 0, z).x] as [number, number]).sort((a, b) => a[0] - b[0])
    const xs: [number, number][] = []
    for (const [x0, x1] of spans) {
        const last = xs.at(-1)
        if (last && x0 <= last[1] + 1) { last[1] = Math.max(last[1], x1) } else { xs.push([x0, x1]) }
    }
    const north = Math.max(...boxes.map(b => b[3]))
    const south = Math.min(...boxes.map(b => b[1]))
    return { xs, y0: lngLatToTile(0, north, z).y, y1: lngLatToTile(0, south, z).y }
}

/** Number of columns across the list of intervals */
export const TileRangeColumns = (r: TileRange): number => r.xs.reduce((n, [x0, x1]) => n + x1 - x0 + 1, 0)

/** Number of grid cells in the extent (an upper bound before skipping; used to check the export count limit). 0 if there are no boxes */
export const CountTiles = (boxes: LonLatBoxes, minZoom: number, maxZoom: number): number => {
    if (!boxes.length) { return 0 }
    let count = 0
    for (let z = minZoom; z <= maxZoom; z++) {
        const r = TileRangeAt(boxes, z)
        count += TileRangeColumns(r) * (r.y1 - r.y0 + 1)
    }
    return count
}
