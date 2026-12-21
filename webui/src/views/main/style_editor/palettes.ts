import { Color, interpolates } from "kazamap-shared/style"

// Palettes for coloring by data (data mode and the starting flow). A list for UI convenience; only color values are saved.
// A few colors that are not too pale on a map were taken from ColorBrewer (Cynthia Brewer, Apache-2.0), viridis (CC0) and Tableau 10.
// Colors between them are filled with the spec's color interpolation (Lab) for the number of steps (no own color space code is written).

export type PaletteKind = "sequential" | "diverging" | "categorical"

export interface Palette {
    id: string
    kind: PaletteKind
    colors: string[]
}

export const PALETTES: Palette[] = [
    { id: "blues", kind: "sequential", colors: ["#deebf7", "#9ecae1", "#4292c6", "#08306b"] },
    { id: "greens", kind: "sequential", colors: ["#e5f5e0", "#a1d99b", "#41ab5d", "#00441b"] },
    { id: "oranges", kind: "sequential", colors: ["#fee6ce", "#fdae6b", "#f16913", "#7f2704"] },
    { id: "reds", kind: "sequential", colors: ["#fee0d2", "#fc9272", "#ef3b2c", "#67000d"] },
    { id: "purples", kind: "sequential", colors: ["#efedf5", "#bcbddc", "#807dba", "#3f007d"] },
    { id: "ylorrd", kind: "sequential", colors: ["#ffffb2", "#fecc5c", "#fd8d3c", "#f03b20", "#bd0026"] },
    { id: "ylgnbu", kind: "sequential", colors: ["#ffffcc", "#a1dab4", "#41b6c4", "#2c7fb8", "#253494"] },
    { id: "viridis", kind: "sequential", colors: ["#440154", "#3b528b", "#21918c", "#5ec962", "#fde725"] },
    { id: "rdylbu", kind: "diverging", colors: ["#d7191c", "#fdae61", "#ffffbf", "#abd9e9", "#2c7bb6"] },
    { id: "spectral", kind: "diverging", colors: ["#d7191c", "#fdae61", "#ffffbf", "#abdda4", "#2b83ba"] },
    { id: "tableau10", kind: "categorical", colors: ["#4e79a7", "#f28e2b", "#e15759", "#76b7b2", "#59a14f", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#bab0ac"] },
    { id: "set2", kind: "categorical", colors: ["#66c2a5", "#fc8d62", "#8da0cb", "#e78ac3", "#a6d854", "#ffd92f", "#e5c494", "#b3b3b3"] },
    { id: "dark2", kind: "categorical", colors: ["#1b9e77", "#d95f02", "#7570b3", "#e7298a", "#66a61e", "#e6ab02", "#a6761d", "#666666"] },
]

/** Color of "other" for categories. */
export const OTHER_COLOR = "#9ca3af"

/** Palettes for steps (ordered) and palettes for categories. */
export const BREAK_PALETTES = PALETTES.filter(p => p.kind !== "categorical")
export const CATEGORY_PALETTES = PALETTES.filter(p => p.kind === "categorical")

const toHex = (n: number) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, "0")
const hexOf = (c: Color) => {
    const [r, g, b] = c.rgb
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`
}

/**
 * n colors from a palette. For steps (ordered) it interpolates n equal divisions from end to end. For categories it uses colors in order and repeats if there are not enough.
 * reverse flips the direction.
 */
export const paletteColors = (palette: Palette, n: number, reverse = false): string[] => {
    const base = reverse ? [...palette.colors].reverse() : palette.colors
    if (palette.kind === "categorical") { return Array.from({ length: n }, (_v, i) => base[i % base.length]) }
    if (n <= 1) { return [base[Math.floor(base.length / 2)]] }
    const colors = base.map(c => Color.parse(c)!)
    return Array.from({ length: n }, (_v, i) => {
        const t = i / (n - 1) * (colors.length - 1)
        const k = Math.min(colors.length - 2, Math.floor(t))
        return hexOf(interpolates.color(colors[k], colors[k + 1], t - k, "lab"))
    })
}

export const paletteById = (id: string) => PALETTES.find(p => p.id === id) ?? PALETTES[0]
