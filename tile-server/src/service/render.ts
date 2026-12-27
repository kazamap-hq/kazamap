import { ResponseApiError, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { RasterEnabled } from "@src/manager/raster"
import { GetGlyphs, GetSprite } from "@src/manager/render_assets"
import { ServiceDef } from "@src/router"

const assetHeaders = (contentType: string) => ({ "Content-Type": contentType, "X-Content-Type-Options": "nosniff" })

/**
 * `POST /render/png` only passes authentication and returns 501 at once, with no logic: an explicit out-of-scope stub,
 * rather than a broken stub that pretends to work.
 * `GET /render/glyphs/...` and `GET /render/sprite/...` are where the raster render worker fetches fonts and sprites (manager/render_assets.ts).
 * SECURITY (unauthenticated access, SSRF): no authentication (the worker holds no key); they only fetch URLs written in saved styles.
 * `GET /render/status` (Bearer) says whether rasters can be rendered (RENDER_URL is set). The API uses it to decide whether to offer rasters on screen
 */
const RenderService = () => {
    const post_png: ServiceDef = async () => {
        return ResponseApiError({ statusCode: 501, position: "RENDER", reason: "not_implemented", message: "png rendering is not implemented yet" })
    }

    /** `GET /render/glyphs/<base64url of the original URL>/<fontstack>/<range>.pbf` */
    const get_glyphs: ServiceDef = [async params => {
        const [key, fontstack, range, ...rest] = params.path ?? []
        if (!key || !fontstack || !range || rest.length) { return ResponseStatusCode(404) }
        const asset = await GetGlyphs(key, fontstack, range)
        if (!asset) { return ResponseStatusCode(404) }
        return { statusCode: 200, headers: assetHeaders(asset.contentType), body: asset.body }
    }, { allowGuest: true, enableSubPath: true }]

    /** `GET /render/sprite/<base64url of the original URL>[@2x].json|png` */
    const get_sprite: ServiceDef = [async params => {
        const [file, ...rest] = params.path ?? []
        if (!file || rest.length) { return ResponseStatusCode(404) }
        const asset = await GetSprite(file)
        if (!asset) { return ResponseStatusCode(404) }
        return { statusCode: 200, headers: assetHeaders(asset.contentType), body: asset.body }
    }, { allowGuest: true, enableSubPath: true }]

    const get_status: ServiceDef = async () => ResponseJson({ enabled: RasterEnabled() })

    return { post_png, get_glyphs, get_sprite, get_status }
}

export default RenderService
