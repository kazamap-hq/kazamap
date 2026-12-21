/**
 * Tile enumeration, shared by PMTiles export and seed.
 * Yields the grid inside the bbox one by one instead of building an array, so wide ranges at high zoom do not blow up count or memory.
 * With hasData, tiles without rows are skipped together with all lower zooms (no empty areas such as the sea). The order is
 * parent to child (depth first), not zoom by zoom.
 * hasData can also return a mark (object): descendants of a marked tile are yielded with the same mark without checking
 * (subtrees fully inside a polygon, for basemaps in basemap.ts).
 */

import type { LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { CountTiles, type TileRange, TileRangeAt } from "kazamap-shared/helpers/tile_grid"

export interface TileCoord { z: number; x: number; y: number }
/** A marked tile (a tile hasData returned a mark for, and its descendants) */
export type MarkedTile<M> = TileCoord & { mark?: M }
// Grid counting is shared with the estimate in the web UI's seed dialog (shared/helpers/tile_grid.ts)
export { CountTiles, TileRangeAt }

/**
 * Whether each given tile has rows. false skips the tile and its children; a mark (object) means yes, and descendants get the same
 * mark without checking. See TilesWithData in tile.ts.
 */
export type HasData<M extends object = never> = (tiles: TileCoord[]) => Promise<(boolean | M)[]>
/**
 * Number of skipped grid cells: the skipped tile and those under it in range at lower zooms, i.e. the part of CountTiles
 * that was not yielded (for seed progress).
 */
export type OnSkip = (count: number) => void

/** Number of grid cells in range for t and the zooms below it up to maxZoom (x per interval; two intervals across the antimeridian) */
const subtreeCount = (t: TileCoord, ranges: TileRange[], maxZoom: number): number => {
    let count = 0
    for (let z = t.z; z <= maxZoom; z++) {
        const d = 2 ** (z - t.z)
        const r = ranges[z]
        const h = Math.min((t.y + 1) * d - 1, r.y1) - Math.max(t.y * d, r.y0) + 1
        if (h <= 0) { continue }
        for (const [x0, x1] of r.xs) {
            const w = Math.min((t.x + 1) * d - 1, x1) - Math.max(t.x * d, x0) + 1
            if (w > 0) { count += w * h }
        }
    }
    return count
}

/** Whether x falls in one of the intervals */
const inColumns = (x: number, r: TileRange): boolean => r.xs.some(([x0, x1]) => x >= x0 && x <= x1)

/** Checks each tile (null for skipped ones; marked ones are returned with the mark) */
const judge = async <M extends object>(tiles: TileCoord[], hasData?: HasData<M>, onSkip?: () => (t: TileCoord) => void): Promise<(MarkedTile<M> | null)[]> => {
    if (!hasData || tiles.length === 0) { return tiles }
    const flags = await hasData(tiles)
    const skip = onSkip?.()
    return tiles.map((t, i) => {
        const f = flags[i]
        if (f === false) { skip?.(t); return null }
        return typeof f === "object" && f !== null ? { ...t, mark: f } : t
    })
}

const keepWithData = async <M extends object>(tiles: TileCoord[], hasData?: HasData<M>, onSkip?: () => (t: TileCoord) => void): Promise<MarkedTile<M>[]> =>
    (await judge(tiles, hasData, onSkip)).filter((t): t is MarkedTile<M> => t !== null)

export interface EnumerateOptions {
    /**
     * How many parents are batched when checking children (default 1: per parent). Batching puts more tiles into one hasData call
     * and cuts the number of queries (for basemaps, the inside check reads large geometries, so batching reuses the loaded geometry
     * and PostGIS's prepared geometry). The order is depth first per batch of parents.
     */
    expandBatch?: number
}

/**
 * Yields the tiles from minZoom to maxZoom that intersect the range (1 or 2 boxes; across the antimeridian, the eastern and western
 * edge columns). With hasData, tiles without rows and the zooms below them are skipped (the skipped count goes to onSkip).
 * Yields nothing without boxes.
 */
export async function* EnumerateTiles<M extends object = never>(
    boxes: LonLatBoxes, minZoom: number, maxZoom: number, hasData?: HasData<M>, onSkip?: OnSkip, options: EnumerateOptions = {},
): AsyncGenerator<MarkedTile<M>> {
    if (!boxes.length) { return }
    const ranges = Array.from({ length: maxZoom + 1 }, (_v, z) => TileRangeAt(boxes, z))
    const batch = Math.max(1, options.expandBatch ?? 1)
    const skipper = onSkip ? () => (t: TileCoord) => onSkip(subtreeCount(t, ranges, maxZoom)) : undefined

    // The minZoom grid is checked row by row: at a large minZoom there are many cells, so not in one call
    const top = ranges[minZoom]
    for (let y = top.y0; y <= top.y1; y++) {
        const row: TileCoord[] = []
        for (const [x0, x1] of top.xs) {
            for (let x = x0; x <= x1; x++) { row.push({ z: minZoom, x, y }) }
        }
        // Depth first. Only tiles that passed the check go on the stack
        const stack = (await keepWithData(row, hasData, skipper)).reverse()
        while (stack.length > 0) {
            const parents: MarkedTile<M>[] = []
            while (stack.length > 0 && parents.length < batch) {
                const t = stack.pop()!
                yield t
                if (t.z < maxZoom) { parents.push(t) }
            }
            const families = parents.map(t => {
                const r = ranges[t.z + 1]
                const children: MarkedTile<M>[] = []
                for (let cy = Math.max(t.y * 2, r.y0); cy <= Math.min(t.y * 2 + 1, r.y1); cy++) {
                    for (let cx = t.x * 2; cx <= t.x * 2 + 1; cx++) {
                        if (inColumns(cx, r)) { children.push({ z: t.z + 1, x: cx, y: cy, ...(t.mark ? { mark: t.mark } : {}) }) }
                    }
                }
                return children
            })
            // Marked subtrees are not checked (descendants share the mark). Children of the other parents are checked in one call
            const unmarked = families.flatMap((children, i) => parents[i].mark ? [] : children)
            const judged = await judge(unmarked, hasData, skipper)
            let k = 0
            const kept = families.map((children, i) => parents[i].mark ? children : children.map(() => judged[k++]).filter((t): t is MarkedTile<M> => t !== null))
            // Push from the last parent so the first parent's children come out next
            for (let i = kept.length - 1; i >= 0; i--) {
                for (let j = kept[i].length - 1; j >= 0; j--) { stack.push(kept[i][j]) }
            }
        }
    }
}
