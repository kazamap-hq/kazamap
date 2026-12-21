import { COVER_MAX_BYTES, COVER_MAX_SIDE } from "kazamap-shared/types/shares"
import type * as maplibregl from "maplibre-gl"
import { LOADING_LAYER_ID } from "../tile_loading"

// Captures the cover image: the current map view as WebP (base64) within COVER_MAX_SIDE px per side and COVER_MAX_BYTES.
// The map canvas can only be read right after drawing (preserveDrawingBuffer is off), so it is copied to the scaled canvas
// synchronously inside a render event. Waits for tiles (idle) and hides the loading placeholder (hatching).

/** Waits until the map has finished drawing, then copies the canvas right after a render to the scaled canvas */
const drawScaled = (map: maplibregl.Map): Promise<HTMLCanvasElement> => new Promise(resolve => {
    const draw = () => {
        const src = map.getCanvas()
        const scale = Math.min(1, COVER_MAX_SIDE / Math.max(src.width, src.height))
        const out = document.createElement("canvas")
        out.width = Math.max(1, Math.round(src.width * scale))
        out.height = Math.max(1, Math.round(src.height * scale))
        const ctx = out.getContext("2d")
        if (ctx) {
            ctx.imageSmoothingQuality = "high"
            ctx.drawImage(src, 0, 0, out.width, out.height)
        }
        resolve(out)
    }
    map.once("idle", () => {
        // Copy in the render right after idle (the canvas contents are still available inside it)
        map.once("render", draw)
        map.triggerRepaint()
    })
    map.triggerRepaint()
})

const toWebp = (canvas: HTMLCanvasElement, quality: number) => new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/webp", quality))

const toBase64 = async (blob: Blob): Promise<string> => {
    const bytes = new Uint8Array(await blob.arrayBuffer())
    let binary = ""
    for (let i = 0; i < bytes.length; i += 0x8000) { binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)) }
    return btoa(binary)
}

/** Captures the current map view as WebP (base64). Returns null when WebP cannot be produced or the result exceeds the limit */
export const CaptureCover = async (map: maplibregl.Map): Promise<string | null> => {
    const loading = map.getLayer(LOADING_LAYER_ID) ? map.getLayoutProperty(LOADING_LAYER_ID, "visibility") ?? "visible" : null
    let canvas: HTMLCanvasElement
    try {
        if (loading !== null) { map.setLayoutProperty(LOADING_LAYER_ID, "visibility", "none") }
        canvas = await drawScaled(map)
    } finally {
        if (loading !== null && map.getLayer(LOADING_LAYER_ID)) { map.setLayoutProperty(LOADING_LAYER_ID, "visibility", loading) }
    }
    // Lower the quality until it fits the limit (a browser that cannot encode WebP returns PNG, which the type tells apart)
    for (const quality of [0.8, 0.6, 0.4, 0.25]) {
        const blob = await toWebp(canvas, quality)
        if (!blob || blob.type !== "image/webp") { return null }
        if (blob.size <= COVER_MAX_BYTES) { return await toBase64(blob) }
    }
    return null
}
