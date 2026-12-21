// Paper sizes and scale for map printing. Only calculations that do not depend on the screen.
// Paper is laid out at real size in CSS mm (1 in = 96 px). The map part is drawn at the same CSS size, so the scale comes from "how many meters one CSS px is on the ground".

/** Paper sizes in mm as [width, height] in portrait (JIS A and B series; landscape swaps width and height) */
export const PAPERS = {
    a4: [210, 297],
    a3: [297, 420],
    b5: [182, 257],
    b4: [257, 364],
    a2: [420, 594],
    a1: [594, 841],
    a0: [841, 1189],
} as const satisfies Record<string, readonly [number, number]>
/** Names of the paper sizes */
export type PaperSize = keyof typeof PAPERS
export const PAPER_SIZES = Object.keys(PAPERS) as PaperSize[]

/** Paper orientation */
export type PaperOrientation = "landscape" | "portrait"
/** Layout */
export const PRINT_LAYOUTS = ["legend_right", "legend_bottom", "map_only"] as const
export type PrintLayout = typeof PRINT_LAYOUTS[number]
/** Resolution (default 200) */
export const PRINT_DPIS = [150, 200, 300] as const
export const DEFAULT_PRINT_DPI = 200

/** Paper margin (mm) */
export const PAPER_MARGIN_MM = 10
/** Pixels in one CSS mm */
export const PX_PER_MM = 96 / 25.4

/** Paper width and height (mm) */
export const PaperMm = (size: PaperSize, orientation: PaperOrientation): [number, number] => {
    const [w, h] = PAPERS[size]
    return orientation === "landscape" ? [h, w] : [w, h]
}

/** Length of the equator in Web Mercator (m), and the size of a MapLibre tile (px) */
const EARTH_CIRCUMFERENCE = 2 * Math.PI * 6378137
const TILE_SIZE = 512

/** Ground length (m) of one CSS px at the center latitude and zoom */
export const MetersPerPx = (lat: number, zoom: number) => EARTH_CIRCUMFERENCE * Math.cos(lat * Math.PI / 180) / (TILE_SIZE * 2 ** zoom)

/** Denominator of the scale (how many mm on the ground one mm on paper is, at the center latitude) */
export const ScaleDenominator = (lat: number, zoom: number) => MetersPerPx(lat, zoom) * 1000 * PX_PER_MM

/** Zoom that matches a scale denominator ("Specify scale") */
export const ZoomForScale = (lat: number, denominator: number) =>
    Math.log2(EARTH_CIRCUMFERENCE * Math.cos(lat * Math.PI / 180) * 1000 * PX_PER_MM / (TILE_SIZE * denominator))

/** Denominators listed in "Specify scale" */
export const PRESET_SCALES = [1_000, 2_500, 5_000, 10_000, 25_000, 50_000, 100_000, 200_000, 500_000, 1_000_000] as const

/** Rounds to digits significant digits */
const roundSignificant = (n: number, digits: number) => {
    if (n <= 0 || !Number.isFinite(n)) { return n }
    const unit = 10 ** (Math.floor(Math.log10(n)) - digits + 1)
    return Math.round(n / unit) * unit
}

/** Denominator shown in the scale text (the number itself when it matches the specified scale, otherwise rounded to 2 significant digits) */
export const ShownDenominator = (exact: number) => {
    const preset = PRESET_SCALES.find(p => Math.abs(exact / p - 1) < 0.005)
    return preset ?? roundSignificant(exact, 2)
}

/**
 * Scale text. template has the form "1:{n}" or "1/{n}" (from the language file).
 * When there is a word for myriad (10,000; the Japanese counterpart), it is used where the myriad and thousand places can express the number (e.g. 25,000 as "2 myriad 5 thousand").
 * Without a thousand word, the part below a myriad is written with digits. Languages without these words use digits only (1:25,000).
 */
export const ScaleText = (denominator: number, template: string, bcp47: string, words: { myriad: string, thousand: string }) => {
    const num = (v: number) => v.toLocaleString(bcp47)
    const man = Math.floor(denominator / 10_000)
    const rest = denominator % 10_000
    const n = !words.myriad || man === 0 ? num(denominator)
        : rest === 0 ? `${num(man)}${words.myriad}`
            : rest % 1000 === 0 && words.thousand ? `${num(man)}${words.myriad}${rest / 1000}${words.thousand}`
                : `${num(man)}${words.myriad}${num(rest)}`
    return template.replace("{n}", n)
}

/** Scale bar length (m: the longest of 1, 2, 5 x 10^n that fits maxPx) and its px */
export const ScaleBar = (metersPerPx: number, maxPx: number): { meters: number, px: number } => {
    const max = metersPerPx * maxPx
    const pow = 10 ** Math.floor(Math.log10(max))
    const meters = [5, 2, 1].map(m => m * pow).find(m => m <= max) ?? pow
    return { meters, px: meters / metersPerPx }
}

/** Tick label of the scale bar (km from 1 km) */
export const DistanceText = (meters: number) => meters >= 1000 ? `${(meters / 1000).toLocaleString()} km` : `${meters.toLocaleString()} m`
