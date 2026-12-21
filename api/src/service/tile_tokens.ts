import type { RequestEvent, RequestParams } from "@src/app"
import type { ServiceDef, ServiceType } from "@src/router"
import { ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { LookupTileLayers, SavedOverviewLayerIds, TableLayerError, TileLayerRole } from "@src/manager/table_layer"
import { SignTileTokens, TileTokenEnabled } from "@src/manager/tile_token"
import { RoleMissingFor } from "@src/manager/role_conn"
import { AUTO_LAYER_TAG } from "kazamap-shared/types/tables"
import type { TileTokenResponse } from "kazamap-shared/types/layers"
import _ from "ansuko"
import { LayerStates } from "./layers"

/**
 * Tile tokens for private layers in strict mode.
 *
 * - POST /tile_tokens: body { layer_ids: string[] } (1 to 200). Response TileTokenResponse { required, exp, tokens: { [layer_id]: token } }.
 *   layer_ids that fail the check are left out of tokens, without a reason (missing, not visible and not grantable look the same).
 *   With required: false (simple mode, no TILE_SIGN_KEY) tokens is empty and the web UI adds no token.
 *   503 invalid_config when the key cannot be read. The web UI adds ?t= in MapLibre's transformRequest and refreshes before exp.
 *
 * SECURITY (authorization):
 * - Saved layers (map_layers uid) and their overview levels (`<uid>-ov<n>`): only those passing the layer check (LayerStates in
 *   layers.ts: owner, admin, shares, shares through a map; in strict mode EXPLAIN with the viewer's current role, RLS-protected
 *   layers are not granted). Overview levels follow their source layer.
 * - Everything else (layers the API creates on its own: the table view's map, shape editing and their levels; AUTO_LAYER_TAG):
 *   only when the pg_role recorded in tile-server equals the requester's current role (TileLayerRole). That role can read the
 *   same data directly, and layer_ids are separate per role. tile-server never returns the role name; it is asked and only
 *   answers whether it matches.
 * - An id that looks like a saved layer but fails the check is not tried as an automatic layer either (it lacks the automatic
 *   tag anyway, and this avoids the lookup).
 * - No tokens for map images (`map:<public_id>`) yet (the web UI does not use them).
 * - Not issued to public link viewers (no sign-in). Public link layers use visibility public (public links in maps.ts and layers.ts).
 * - A token says only "this layer_id, until when", not who it was issued to. Within one time bucket it is the same string,
 *   so the CDN can share it.
 * - Cache-Control: no-store
 * When changing: keep failures indistinguishable and never sign a layer_id that did not pass one of the two checks above.
 */

/** layer_ids accepted per request (same as tile-server's GET /layers) */
const MAX_LAYER_IDS = 200
/** Shape of a tile-server layer_id (same as tile-server's LAYER_ID_PATTERN) */
const LAYER_ID_PATTERN = /^[A-Za-z0-9_-]{1,40}$/
/** Overview level of a saved layer (the form used by SavedOverviewLayerIds in table_layer.ts) */
const OVERVIEW_ID = /^(.+)-ov\d+$/

const POSITION = "TILE_TOKENS"

const noStore = (res: ResponseData): ResponseData => ({ ...res, headers: { ...res.headers, "Cache-Control": "no-store" } })

/** For an overview level, the source layer's uid (only ids listed by SavedOverviewLayerIds). Otherwise the id as is */
const savedUidOf = (layerId: string): string => {
    const m = OVERVIEW_ID.exec(layerId)
    return m && SavedOverviewLayerIds(m[1]).includes(layerId) ? m[1] : layerId
}

/** Saved layers (and levels) the requester may get. seen holds ids recognized as saved layers, granted or not */
const savedGranted = async (event: RequestEvent, ids: string[]): Promise<{ granted: Set<string>, seen: Set<string> }> => {
    const states = await LayerStates(event, _.uniq(ids.map(savedUidOf)))
    const granted = new Set<string>()
    const seen = new Set<string>()
    for (const id of ids) {
        const state = states.get(savedUidOf(id))
        if (!state) { continue }
        seen.add(id)
        if (!state.blocked) { granted.add(id) }
    }
    return { granted, seen }
}

/** Automatic layers whose pg_role is the requester's current role (none in strict mode without a role) */
const autoGranted = async (event: RequestEvent, ids: string[]): Promise<Set<string>> => {
    if (!ids.length) { return new Set() }
    // A regular user who has not picked a role must not read automatic layers of the connection role
    if (RoleMissingFor(event.userInfo?.user)) { return new Set() }
    let role: string
    try {
        role = await TileLayerRole(event.userInfo?.user?.pgRole ?? null)
    } catch (e) {
        if (e instanceof TableLayerError) { return new Set() }
        throw e
    }
    const { rows } = await LookupTileLayers(ids, { pgRole: role })
    return new Set(ids.filter(id => {
        const row = rows.get(id)
        return row?.pg_role_matches === true && (row.tags ?? []).includes(AUTO_LAYER_TAG)
    }))
}

const TileTokensService = (): ServiceType => {

    const post_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
            if (params.path?.length) { return ResponseStatusCode(404) }
            const raw = (params.data as { layer_ids?: unknown } | null)?.layer_ids
            if (!Array.isArray(raw) || !raw.length || raw.length > MAX_LAYER_IDS || !raw.every(v => typeof v === "string" && LAYER_ID_PATTERN.test(v))) {
                return { ...ResponseApiError({ position: POSITION, reason: "invalid_body" }), statusCode: 400 }
            }
            if (!TileTokenEnabled()) { return noStore(ResponseJson({ required: false, exp: null, tokens: {} } satisfies TileTokenResponse)) }
            const ids = _.uniq(raw as string[])
            const saved = await savedGranted(event, ids)
            const auto = await autoGranted(event, ids.filter(id => !saved.seen.has(id)))
            const signed = SignTileTokens(ids.filter(id => saved.granted.has(id) || auto.has(id)))
            if ("error" in signed) { return { ...ResponseApiError({ position: POSITION, reason: "invalid_config" }), statusCode: 503 } }
            return noStore(ResponseJson({ required: true, exp: signed.exp, tokens: signed.tokens } satisfies TileTokenResponse))
        },
        { role: "user", readOnly: true },
    ]

    return { post_index }
}

export default TileTokensService
