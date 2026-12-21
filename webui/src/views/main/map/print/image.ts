import type * as maplibregl from "maplibre-gl"
import { RenderMap } from "./capture"

// Map image export. Shows an image frame over the map that fills the preview, and the user moves the map to fit it.
// What is inside the frame is scaled to the specified px as it looks (the ratio of text and lines to the map is the same as on screen). Margins (with a choosable color) are added around the frame,
// and the attribution is burned in by default (at a corner inside the map or in the margin below; it can be turned off). Sizes are calculated in "CSS px of the frame on screen" and scaled by 1/k when drawing.

/** Aspect ratio (paper is the same as print paper; free sets width and height separately) */
export const IMAGE_RATIOS = ["paper", "16:9", "4:3", "3:2", "1:1", "free"] as const
export type ImageRatio = typeof IMAGE_RATIOS[number]
/** Image file formats */
export const IMAGE_FORMATS = ["png", "jpeg"] as const
export type ImageFormat = typeof IMAGE_FORMATS[number]
/** JPEG quality */
export const JPEG_QUALITIES = { high: 0.92, medium: 0.8, low: 0.6 } as const
export type JpegQuality = keyof typeof JPEG_QUALITIES
export const JPEG_QUALITY_KEYS = Object.keys(JPEG_QUALITIES) as JpegQuality[]
/** Where the attribution goes (below takes a strip below the map) */
export const IMAGE_ATTR_PLACES = ["bottom_right", "bottom_left", "top_right", "top_left", "below"] as const
export type ImageAttrPlace = typeof IMAGE_ATTR_PLACES[number]
/** Maximum image width and height (px; the size a 2D canvas can draw) */
export const IMAGE_MAX_PX = 16384

/** Attribution font (CSS px of the frame on screen), line height and inner padding */
const ATTR_FONT_PX = 11
const ATTR_LINE = 1.4
const ATTR_PAD = 4
/** Maximum width of attribution placed inside the map (relative to the map width) */
const ATTR_MAX_RATIO = 0.7

/** Settings of the image to export */
export interface ImageSpec {
    width: number
    height: number
    margin: number
    /** Margin color (null is transparent; PNG only) */
    marginColor: string | null
    /** Background of the attribution placed inside the map (CSS color, including opacity) */
    attrBackground: string
    /** Text color of the attribution placed inside the map (chosen from the background) */
    attrTextColor: string
    /** Attribution to burn in (null for none) */
    attribution: string | null
    place: ImageAttrPlace
}

interface Rect {
    x: number
    y: number
    w: number
    h: number
}
/** Layout of the image frame on the preview (see the fields) */
export interface ImageLayout {
    /** CSS px on screen / px of the image */
    k: number
    /** Position of the frame (the whole image including margins) on screen, from the top left of the preview */
    frame: Rect
    /** Map part (from the top left of the frame) */
    map: Rect
    /** Attribution box (from the top left of the frame; lines are wrapped; truncated tells whether lines that did not fit were dropped) */
    attribution: (Rect & { lines: string[], color: string, truncated: boolean }) | null
    font: string
}

const fontFamily = () => getComputedStyle(document.body).fontFamily || "sans-serif"
let measureCtx: CanvasRenderingContext2D | null = null
/** Wraps text to fit the width (Japanese has no spaces, so it is wrapped by characters) */
const wrapLines = (text: string, maxWidth: number, font: string): { lines: string[], width: number } => {
    measureCtx ??= document.createElement("canvas").getContext("2d")
    const ctx = measureCtx
    if (!ctx) { return { lines: text.split("\n"), width: maxWidth } }
    ctx.font = font
    const lines: string[] = []
    for (const paragraph of text.split("\n")) {
        let line = ""
        for (const c of paragraph) {
            if (line && ctx.measureText(line + c).width > maxWidth) {
                lines.push(line.trimEnd())
                line = c.trimStart()
            } else {
                line += c
            }
        }
        if (line) { lines.push(line) }
    }
    const width = Math.max(0, ...lines.map(l => ctx.measureText(l).width))
    return { lines, width }
}

/** Layout when the image frame is fitted into the preview size (area) */
export const ImageLayoutOf = (spec: ImageSpec, area: { width: number, height: number }, padding = 24): ImageLayout | null => {
    const k = Math.min((area.width - padding * 2) / spec.width, (area.height - padding * 2) / spec.height)
    if (!(k > 0)) { return null }
    const font = `${ATTR_FONT_PX}px ${fontFamily()}`
    const fw = spec.width * k
    const fh = spec.height * k
    const m = Math.min(spec.margin * k, fw / 4, fh / 4)
    const map: Rect = { x: m, y: m, w: fw - m * 2, h: fh - m * 2 }
    let attribution: ImageLayout["attribution"] = null
    if (spec.attribution) {
        const below = spec.place === "below"
        const lineH = ATTR_FONT_PX * ATTR_LINE
        let { lines, width: textW } = wrapLines(spec.attribution, (below ? map.w : map.w * ATTR_MAX_RATIO) - ATTR_PAD * 2, font)
        // If placing it inside the map makes it too tall, wrap again at the full map width; lines that still do not fit are dropped (so it does not overflow the map part)
        if (!below && lines.length * lineH > map.h / 3) { ({ lines, width: textW } = wrapLines(spec.attribution, map.w - ATTR_PAD * 2, font)) }
        const maxLines = Math.max(1, Math.floor((map.h * (below ? 0.5 : 1) - ATTR_PAD * 2) / lineH))
        const truncated = lines.length > maxLines
        lines = lines.slice(0, maxLines)
        const h = lines.length * lineH + ATTR_PAD * 2
        if (below) {
            map.h = Math.max(1, map.h - h)
            attribution = { x: map.x, y: map.y + map.h, w: map.w, h, lines, color: TextColorOn(spec.marginColor), truncated }
        } else {
            const w = Math.min(map.w, textW + ATTR_PAD * 2)
            const right = spec.place.endsWith("right")
            const bottom = spec.place.startsWith("bottom")
            attribution = { x: right ? map.x + map.w - w : map.x, y: bottom ? map.y + map.h - h : map.y, w, h, lines, color: spec.attrTextColor, truncated }
        }
    }
    return { k, frame: { x: (area.width - fw) / 2, y: (area.height - fh) / 2, w: fw, h: fh }, map, attribution, font }
}

/** Look of the attribution box (the same in the preview and when drawing) */
export const ATTR_STYLE = {
    fontPx: ATTR_FONT_PX,
    line: ATTR_LINE,
    pad: ATTR_PAD,
    color: "#333",
}

const rgbOf = (hex: string | null) => {
    const m = hex ? /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex) : null
    return m ? [m[1], m[2], m[3]].map(v => parseInt(v, 16)) : null
}
/** Color (#rrggbb) and opacity (0 to 100 %) to a CSS rgba */
export const RgbaOf = (hex: string, opacity: number) => {
    const [r, g, b] = rgbOf(hex) ?? [255, 255, 255]
    return `rgba(${r}, ${g}, ${b}, ${Math.min(100, Math.max(0, opacity)) / 100})`
}
/** Text color on a background color (white for dark colors; the default dark gray for transparent; opacity is not considered, so a translucent black gets white text) */
export const TextColorOn = (hex: string | null) => {
    const rgb = rgbOf(hex)
    if (!rgb) { return ATTR_STYLE.color }
    const [r, g, b] = rgb
    return 0.299 * r + 0.587 * g + 0.114 * b < 128 ? "#eee" : ATTR_STYLE.color
}

/** Angle regarded as tilted (same as the print's) */
const PITCHED_DEG = 0.5

/** A 2D canvas cannot be created or turned into an image (area and memory limits; the limits differ by browser) */
export class ImageTooLargeError extends Error {
    constructor() {
        super("image is too large for this device")
        this.name = "ImageTooLargeError"
    }
}

/** Result of CaptureImage */
export interface CapturedImage {
    blob: Blob
    width: number
    height: number
    /** Whether it was shrunk because of the canvas limit */
    lowered: boolean
}

/**
 * Makes an image of the map inside the frame. The map container is temporarily set to the size and position of the map part (centered on the map part's center),
 * pixelRatio is set to 1/k and the map is drawn, then margins, map and attribution are layered on a 2D canvas. The container and center are restored afterwards.
 * When tilted the container is not shrunk (perspective depends on the container height, so shrinking would give a wider angle than the frame shows): the whole preview is drawn
 * and the map part is cut out. The larger drawn area reaches the canvas limit sooner (when it does, it is shrunk and reported as usual).
 */
export const CaptureImage = async (
    map: maplibregl.Map, layout: ImageLayout, spec: ImageSpec, format: ImageFormat, quality: JpegQuality, signal: AbortSignal,
): Promise<CapturedImage> => {
    const container = map.getContainer()
    const center = map.getCenter()
    const mapX = layout.frame.x + layout.map.x
    const mapY = layout.frame.y + layout.map.y
    const crop = map.getPitch() > PITCHED_DEG
    const saved = { left: container.style.left, top: container.style.top, width: container.style.width, height: container.style.height }
    try {
        if (!crop) {
            const mapCenter = map.unproject([mapX + layout.map.w / 2, mapY + layout.map.h / 2])
            Object.assign(container.style, {
                left: `${mapX}px`,
                top: `${mapY}px`,
                width: `${layout.map.w}px`,
                height: `${layout.map.h}px`,
            })
            map.resize()
            map.jumpTo({ center: mapCenter })
        }
        return await RenderMap(map, 96 / layout.k, signal, async canvas => {
            // px per CSS px of the canvas (width and height can differ slightly because of rounding down)
            const sx = canvas.width / (crop ? container.clientWidth : layout.map.w)
            const sy = canvas.height / (crop ? container.clientHeight : layout.map.h)
            // When pixelRatio drops because of the canvas limit, shrink the whole image by the same ratio
            // (MapLibre rounds the canvas size down, so a difference under 1 % is not treated as shrunk)
            const fit = sx * layout.k
            const s = fit < 0.99 ? fit : 1
            const out = document.createElement("canvas")
            out.width = Math.round(spec.width * s)
            out.height = Math.round(spec.height * s)
            const ctx = out.getContext("2d")
            if (!ctx) { throw new ImageTooLargeError() }
            // From here, drawing is in CSS px of the frame on screen
            ctx.scale(s / layout.k, s / layout.k)
            if (spec.marginColor) {
                ctx.fillStyle = spec.marginColor
                ctx.fillRect(0, 0, layout.frame.w, layout.frame.h)
            }
            // Transparent parts of the map become white (JPEG has no transparency)
            ctx.fillStyle = "#fff"
            ctx.fillRect(layout.map.x, layout.map.y, layout.map.w, layout.map.h)
            if (crop) {
                ctx.drawImage(canvas, mapX * sx, mapY * sy, layout.map.w * sx, layout.map.h * sy, layout.map.x, layout.map.y, layout.map.w, layout.map.h)
            } else {
                ctx.drawImage(canvas, layout.map.x, layout.map.y, layout.map.w, layout.map.h)
            }
            const a = layout.attribution
            if (a) {
                const below = spec.place === "below"
                if (!below) {
                    ctx.fillStyle = spec.attrBackground
                    ctx.fillRect(a.x, a.y, a.w, a.h)
                }
                ctx.fillStyle = a.color
                ctx.font = layout.font
                ctx.textBaseline = "middle"
                ctx.textAlign = below ? "right" : "left"
                const lineH = ATTR_FONT_PX * ATTR_LINE
                a.lines.forEach((line, i) => {
                    ctx.fillText(line, below ? a.x + a.w - ATTR_PAD : a.x + ATTR_PAD, a.y + ATTR_PAD + lineH * (i + 0.5))
                })
            }
            const blob = await new Promise<Blob | null>(resolve => out.toBlob(resolve, `image/${format}`, format === "jpeg" ? JPEG_QUALITIES[quality] : undefined))
            // When the area or memory limit is exceeded, the browser returns null instead of throwing
            if (!blob) { throw new ImageTooLargeError() }
            return { blob, width: out.width, height: out.height, lowered: s < 1 }
        })
    } finally {
        if (!crop) {
            Object.assign(container.style, saved)
            map.resize()
            map.jumpTo({ center })
        }
    }
}
