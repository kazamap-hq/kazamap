import { Color } from "kazamap-shared/style"

// Reading and writing color values (color input of the style editor and the highlight colors of simple maps; simple_color.tsx).

/** Color (read with Color of the spec: a CSS color becomes rgb in 0-1 plus alpha). */
const toHex = (n: number) => Math.round(Math.max(0, Math.min(1, n)) * 255).toString(16).padStart(2, "0")
export const rgbaOf = (value: unknown) => {
    const c = typeof value === "string" ? Color.parse(value) : undefined
    return c ? c.rgb : null
}
export const colorString = ([r, g, b]: number[], a: number) => a >= 1
    ? `#${toHex(r)}${toHex(g)}${toHex(b)}`
    : `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${Math.round(a * 100) / 100})`

// ---- Highlight colors of simple maps (selected / hover). From the chosen color, rotate the hue, move toward the lighter side, and snap to a near web-safe color ----

/** Hue rotation (degrees) for selected / hover. */
const SELECTED_HUE_SHIFT = 180
const HOVER_HUE_SHIFT = 90
/** Colors with lower saturation than this, or darker or lighter, are regarded as having no hue (the theme highlight color is kept). */
const MIN_SATURATION = 0.15
const MIN_LIGHTNESS = 0.08
const MAX_LIGHTNESS = 0.95

const hslOf = ([r, g, b]: number[]): [number, number, number] => {
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min
    if (d === 0) { return [0, 0, l] }
    const s = d / (1 - Math.abs(2 * l - 1))
    const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4
    return [(h * 60 + 360) % 360, s, l]
}
const rgbOfHsl = (h: number, s: number, l: number): number[] => {
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs((h / 60) % 2 - 1)), m = l - c / 2
    const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x]
    return [r + m, g + m, b + m]
}
/** Nearest web-safe color (216 colors, each channel 0, 0x33, ... 0xFF). */
const webSafe = (rgb: number[]) => rgb.map(c => Math.round(c * 5) / 5)

/** Highlight color matched to the chosen color. For a color without hue (gray, white, black) it is fallback (the theme highlight color). */
export const shiftedHighlight = (color: string, fallback: { selected: string, hover: string }): { selected: string, hover: string } => {
    const rgb = rgbaOf(color)
    if (!rgb) { return fallback }
    const [h, s, l] = hslOf(rgb)
    if (s < MIN_SATURATION || l < MIN_LIGHTNESS || l > MAX_LIGHTNESS) { return fallback }
    // Move toward the lighter side (also raise saturation so that it stands out on the map)
    const shift = (deg: number) => colorString(webSafe(rgbOfHsl((h + deg) % 360, Math.max(s, 0.8), Math.min(Math.max(l + 0.1, 0.55), 0.7))), 1)
    return { selected: shift(SELECTED_HUE_SHIFT), hover: shift(HOVER_HUE_SHIFT) }
}
