import type * as maplibregl from "maplibre-gl"
import { LOADING_LAYER_ID } from "../../tile_loading"

// Captures the map picture for printing. Raises the pixelRatio of the paper preview's map (real CSS size) to dpi / 96, waits until tiles are all loaded
// (idle; there is no timeout) and turns the canvas into a PNG. The pixelRatio is restored afterwards.
// When the canvas would exceed the WebGL limit MapLibre lowers pixelRatio (maxCanvasSize), so the dpi actually drawn is returned.

let maxCanvasSize: [number, number] | null = null

/** Largest canvas the device's WebGL can draw (the smaller of MAX_TEXTURE_SIZE, MAX_RENDERBUFFER_SIZE and MAX_VIEWPORT_DIMS; MapLibre's default when unreadable) */
export const MaxCanvasSize = (): [number, number] => {
    if (maxCanvasSize) { return maxCanvasSize }
    try {
        const canvas = document.createElement("canvas")
        const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl")
        if (!gl) { return [4096, 4096] }
        const texture = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number
        const renderbuffer = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number
        const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array
        gl.getExtension("WEBGL_lose_context")?.loseContext()
        maxCanvasSize = [Math.min(texture, renderbuffer, viewport[0]), Math.min(texture, renderbuffer, viewport[1])]
    } catch (e) {
        console.warn("[MAP_PRINT]", "webgl limits", e)
        maxCanvasSize = [4096, 4096]
    }
    return maxCanvasSize
}

/** Waits until the map has finished drawing (AbortError when aborted) */
const waitIdle = (map: maplibregl.Map, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const onAbort = () => {
        map.off("idle", onIdle)
        reject(signal.reason)
    }
    const onIdle = () => {
        signal.removeEventListener("abort", onAbort)
        resolve()
    }
    signal.addEventListener("abort", onAbort, { once: true })
    map.once("idle", onIdle)
    map.triggerRepaint()
})

/** Captured map image */
export interface CapturedMap {
    blob: Blob
    /** dpi actually drawn (can be lower because of the canvas limit) */
    dpi: number
    width: number
    height: number
}

/** Draws the map at dpi and hands the drawn canvas to withCanvas (pixelRatio stays raised meanwhile). The loading placeholder (hatching) is not drawn */
export const RenderMap = async <T,>(map: maplibregl.Map, dpi: number, signal: AbortSignal, withCanvas: (canvas: HTMLCanvasElement) => Promise<T>): Promise<T> => {
    signal.throwIfAborted()
    const before = map.getPixelRatio()
    const loading = map.getLayer(LOADING_LAYER_ID) ? map.getLayoutProperty(LOADING_LAYER_ID, "visibility") ?? "visible" : null
    try {
        if (loading !== null) { map.setLayoutProperty(LOADING_LAYER_ID, "visibility", "none") }
        map.setPixelRatio(dpi / 96)
        await waitIdle(map, signal)
        return await withCanvas(map.getCanvas())
    } finally {
        map.setPixelRatio(before)
        if (loading !== null && map.getLayer(LOADING_LAYER_ID)) { map.setLayoutProperty(LOADING_LAYER_ID, "visibility", loading) }
    }
}

/** Draws the map at dpi and makes a PNG (print) */
export const CaptureMap = (map: maplibregl.Map, dpi: number, signal: AbortSignal): Promise<CapturedMap> => RenderMap(map, dpi, signal, async canvas => {
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"))
    if (!blob) { throw new Error("toBlob returned null") }
    const width = map.getContainer().clientWidth
    return { blob, dpi: width ? Math.round(canvas.width / width * 96) : dpi, width: canvas.width, height: canvas.height }
})
