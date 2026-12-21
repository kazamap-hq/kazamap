// Building footprint tile lists (data file lists for the scopes). Read only by the api (via scope_data.ts); not bundled into the web UI.

import type { ScenarioScopeValueDef } from "../types"
import { GOOGLE_BUILDINGS_TILES, MS_BUILDINGS_TILES } from "./buildings_data"

/** Rounds lon/lat to 5 digits (about 1 m). Extents are only used for the selection frame on the map, so this keeps the list JSON small. */
const round5 = (v: number) => Math.round(v * 1e5) / 1e5

/** quadkey -> extent (Web Mercator tile, so a lon/lat box) */
const quadkeyBBox = (quadkey: string): [number, number, number, number] => {
    let x = 0
    let y = 0
    for (const d of quadkey) {
        x = x * 2 + (Number(d) & 1)
        y = y * 2 + (Number(d) >> 1)
    }
    const n = 2 ** quadkey.length
    const lon = (x: number) => x / n * 360 - 180
    const lat = (y: number) => Math.atan(Math.sinh(Math.PI * (1 - 2 * y / n))) * 180 / Math.PI
    return [round5(lon(x)), round5(lat(y + 1)), round5(lon(x + 1)), round5(lat(y))]
}

/**
 * The value is "quadkey.number": the same quadkey can lie in two or more regions across a border, so a number is given by ordering that quadkey's regions by name.
 * URL parts are the region name, the quadkey, and the part number (5 digits).
 */
export const MsTileValues = (): ScenarioScopeValueDef[] => {
    const regionsOf = new Map<string, string[]>()
    const tiles = MS_BUILDINGS_TILES.flatMap(([region, list]) => list.split(" ").map(t => {
        const [quadkey, part, kb] = t.split(".")
        ;(regionsOf.get(quadkey) ?? regionsOf.set(quadkey, []).get(quadkey)!).push(region)
        return { region, quadkey, part, bytes: Number(kb) * 1000 }
    }))
    return tiles.map(({ region, quadkey, part, bytes }) => {
        return {
            value: `${quadkey}.${[...regionsOf.get(quadkey)!].sort().indexOf(region)}`,
            // Region name translations come from language packs (texts[locale].countries and regions), overlaid by global/texts.ts
            label: { en_US: `${region} ${quadkey}` },
            approxBytes: bytes,
            parts: { region, quadkey, part: part.padStart(5, "0") },
            bbox: quadkeyBBox(quadkey),
        }
    })
}

/** The value is an S2 token (level 6). The display name adds the center lon/lat. */
export const GoogleTileValues = (): ScenarioScopeValueDef[] => GOOGLE_BUILDINGS_TILES.map(([token, bytes, w, s, e, n]) => {
    const lat = (s + n) / 2
    const lon = (e < w ? ((w + e + 360) / 2 + 180) % 360 - 180 : (w + e) / 2)
    const at = `${Math.abs(lat).toFixed(1)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(1)}°${lon >= 0 ? "E" : "W"}`
    return { value: token, label: { en_US: `${token} (${at})` }, approxBytes: bytes, bbox: [w, s, e, n] }
})
