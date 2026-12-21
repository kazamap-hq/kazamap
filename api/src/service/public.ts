import type { RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { ImageResponse, ReadImage } from "@src/manager/images"
import { PublicLinkRole, ReadPublicExtent, ResolvePublicToken } from "@src/manager/public_link"
import { AppOrigin } from "@src/manager/public_url"
import { NameTextsFor, SystemLocale } from "@src/manager/mail_texts"
import { First } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { PublicView } from "kazamap-shared/types/public_link"
import type { MapLayerItem } from "kazamap-shared/types/maps"
import type { AppConfig } from "kazamap-shared/types/setup"
import { PublicLayersOf } from "./layers"
import { PublicMapOf } from "./maps"
import { ResolveMapSettings } from "./system"

/**
 * Read endpoints for public links (/p/<token>, opened without signing in).
 *
 * - GET /public/:token: the one target of the link (PublicView; the token decides whether kind is map or layer)
 * - GET /public/:token/cover: its cover image (WebP; 404 if none; used as the OGP image)
 * - GET /public/:token/og: HTML with only og tags for SNS and chat bots (the web UI's nginx forwards bots' /p/<token> here,
 *   because the SPA cannot emit og tags). Only the name, a fixed description and the cover URL; no map contents.
 *   Links that cannot be opened get the same 404 as GET /public/:token.
 *
 * SECURITY (authorization, entry point without sign-in):
 * - No sign-in (allowGuest). The target comes from the token (ResolvePublicToken in manager/public_link.ts). Not allowed,
 *   no public link role in strict mode and a wrong token all give the same 404, without telling which.
 * - Returns only what drawing needs: name, order, each layer's PublicLayer (style, tile URL, simplification levels), basemap,
 *   view, and basemap/font settings. Never the owner's name, email or uid, layer SQL, source tables, tags or permissions.
 *   (It is not a share, so no masked uids either; layers that cannot be given are dropped with their rows.)
 * - Strict mode uses the public link role (public_link_role in app.yaml) with the same check as share recipients
 *   (PublicLayersOf in layers.ts). Simple mode does not check.
 * - Layers placed on the map are given as part of the linked map even if the map owner does not own them (same as map sharing).
 * - Rate limiting belongs in front of kazamap (not limited here).
 * - Cache-Control: no-store (so responses of recreated or disabled links are not kept and reused somewhere).
 * When changing: keep every failure the same 404 and do not add owner or SQL fields to the response.
 */
const PublicService = (): ServiceType => {

    const noStore = (res: ResponseData): ResponseData => ({ ...res, headers: { ...res.headers, "Cache-Control": "no-store" } })

    /** Cover of the public target (SHA-256; null if none) */
    const coverShaOf = async (kind: "map" | "layer", uid: string): Promise<string | null> =>
        (await First<{ cover_sha256: string | null }>(
            `SELECT cover_sha256 FROM ${kind === "map" ? "$T{maps_live}" : "$T{map_layers_live}"} WHERE uid = $1`, [uid]))?.cover_sha256 ?? null

    /** Cover image. For a layer link, no image when the layer cannot be given (the public link role cannot read it in strict mode), same check as the view */
    const cover = async (token: string): Promise<ResponseData> => {
        const target = await ResolvePublicToken(token)
        if (!target) { return ResponseStatusCode(404) }
        if (target.kind === "layer" && !(await PublicLayersOf([target.uid], PublicLinkRole())).has(target.uid)) { return ResponseStatusCode(404) }
        const image = await ReadImage(await coverShaOf(target.kind, target.uid))
        return image ? noStore(ImageResponse(image, "no-store")) : ResponseStatusCode(404)
    }

    const escapeHtml = (v: string): string => v.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" })[c]!)

    /** HTML with og tags only (only for links that open; a layer that cannot be given is 404, same check as the view and cover) */
    const og = async (token: string): Promise<ResponseData> => {
        const target = await ResolvePublicToken(token)
        if (!target) { return ResponseStatusCode(404) }
        let name: string
        if (target.kind === "map") {
            const map = await PublicMapOf(target.uid)
            if (!map) { return ResponseStatusCode(404) }
            name = map.name
        } else {
            const layer = (await PublicLayersOf([target.uid], PublicLinkRole())).get(target.uid)
            if (!layer) { return ResponseStatusCode(404) }
            name = layer.name
        }
        // og:url and og:image need absolute URLs, so they are left out when the web UI origin is unknown (no public_url).
        // twitter:card is summary (covers are at most 256px per side, below the 300x157 of X's summary_large_image).
        // og:description is a fixed text per map or layer (Slack makes no card for pages without og:description).
        // The viewer's language is unknown, so the system default language is used.
        const origin = AppOrigin()
        const names = NameTextsFor(SystemLocale())
        const t = encodeURIComponent(token)
        const hasCover = !!await coverShaOf(target.kind, target.uid)
        const tags: Array<[string, string]> = [
            ["og:type", "website"], ["og:site_name", "kazamap"], ["og:title", name || "kazamap"],
            ["og:description", target.kind === "map" ? names.og_description_map : names.og_description_layer],
            ...origin ? [["og:url", `${origin}/p/${t}`]] as Array<[string, string]> : [],
            ...origin && hasCover ? [["og:image", `${origin}/api/public/${t}/cover`], ["twitter:card", "summary"]] as Array<[string, string]> : [],
        ]
        const meta = tags.map(([k, v]) => `<meta property="${k}" content="${escapeHtml(v)}">`).join("")
        return noStore({
            statusCode: 200,
            headers: { "Content-Type": "text/html; charset=utf-8" },
            body: `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(name || "kazamap")}</title>${meta}</head><body></body></html>`,
        })
    }

    const open = async (params: RequestParams): Promise<ResponseData> => {
        if (params.path?.length === 2 && params.path[1] === "cover") { return cover(params.path[0]) }
        if (params.path?.length === 2 && params.path[1] === "og") { return og(params.path[0]) }
        if (params.path?.length !== 1) { return ResponseStatusCode(404) }
        const target = await ResolvePublicToken(params.path[0])
        if (!target) { return ResponseStatusCode(404) }
        const kind = target.kind
        const role = PublicLinkRole()

        let name: string
        let items: MapLayerItem[]
        let basemap: string | null = null
        let view: PublicView["view"] = null
        if (kind === "map") {
            const map = await PublicMapOf(target.uid)
            if (!map) { return ResponseStatusCode(404) }
            ;({ name, items, basemap, view } = map)
        } else {
            name = ""
            items = [{ layer_uid: target.uid, visible: true, opacity: 1 }]
        }

        const layers = await PublicLayersOf(items.map(i => i.layer_uid), role)
        // Layers that cannot be given or were deleted are dropped entirely (no masked uid placeholder either)
        const shown = items.filter(i => layers.has(i.layer_uid))
        // A layer link does not open when the layer cannot be given (no empty map)
        if (kind === "layer" && !shown.length) { return ResponseStatusCode(404) }
        if (kind === "layer") { name = layers.get(target.uid)!.name }

        return noStore(ResponseJson({
            kind, name, items: shown, layers: shown.map(i => layers.get(i.layer_uid)!), basemap, view,
            extent: kind === "layer" ? await ReadPublicExtent(kind, target.uid) : null, cover: !!await coverShaOf(kind, target.uid),
            settings: ResolveMapSettings(GetConfig<AppConfig>("app") || null),
        } satisfies PublicView))
    }

    const get_index: ServiceDef = [(params: RequestParams) => open(params), { allowGuest: true, enableSubPath: true, disableCheckRole: true }]

    return { get_index }
}

export default PublicService
