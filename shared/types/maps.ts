// Types of the maps service (maps that save a named combination of layers).
// The basemap settings (map in app.yaml) are in map.ts.

import type { LegendSymbol } from "../style/symbol"
import type { LayerStyle } from "./layers"
import type { ShareBlockReason, TargetAccess } from "./shares"
import type { MapRasterUrl } from "./setup"

/** Maximum length of a map name (same as for layers) */
export { LAYER_NAME_MAX_LENGTH as MAP_NAME_MAX_LENGTH } from "./layers"

/** Maximum number of layers on a map (keeps huge JSON from bloating maps) */
export const MAP_MAX_LAYERS = 100

/** One layer placed on a map (an element of maps.layers). The array order is the stacking order (the top is in front). */
export interface MapLayerItem {
    /** uid in map_layers */
    layer_uid: string
    visible: boolean
    /** 0 to 1 */
    opacity: number
    /**
     * Style for this map only (overrides the layer's style; the layer's style when absent). Tiles, data and SQL stay the layer's.
     * Writing uses the same validation as a layer's style (style of POST and PUT /layers). A value identical to the saved one is not validated (so removing a font later does not block saving the map).
     * Reading does not validate, so the web UI finds styles that no longer fit (such as fonts that are not served) with ValidateLayers and draws the layer's style instead.
     */
    style?: LayerStyle
}

/** Map view at the time of saving (in a shape that can be passed straight to maplibre's jumpTo) */
export interface MapViewState {
    /** [lon, lat] */
    center: [number, number]
    zoom: number
    bearing: number
    pitch: number
}

/**
 * One row of layers in GET /maps/:uid. missing: not given to the current user (deleted, not shared, or unreadable with the current role in strict mode).
 * The row stays until the map is saved again.
 * SECURITY (layer visibility): the layer_uid of a missing row is hidden, because the tile URL can be derived from the uid. It is replaced by a `~<position in the saved order>` placeholder,
 * and the map-specific style is not returned either. Sending the placeholder back in layers of PUT /maps/:uid keeps the saved row as it is (a placeholder row cannot be edited,
 * but can be reordered or removed). When the layer is shared but cannot be given for some reason, blocked and name (the layer's name) are set.
 */
export interface MapLayerEntry extends Omit<MapLayerItem, "style"> {
    style?: LayerStyle
    missing: boolean
    /** Why a shared layer cannot be given with the current role (strict mode; ShareBlockReason) */
    blocked?: ShareBlockReason
    /** The layer's name when blocked */
    name?: string
}

/** Prefix of the placeholder uid of a missing row (`~` is not used in uids). The rest is the position in the saved layers. */
export const MAP_HIDDEN_LAYER_PREFIX = "~"

/** Response of GET /maps/:uid, POST and PUT */
export interface MapDoc {
    uid: string
    name: string
    layers: MapLayerEntry[]
    /** basemap id (null is the default) */
    basemap: string | null
    view: MapViewState | null
    /** SHA-256 of the cover image (null if none). Read with GET /maps/:uid/cover?v=<this>. */
    cover: string | null
    /** Access seen by the current user (owner is the owner and admins; a view user cannot edit or delete) */
    access: TargetAccess
    /** Owner's name (display name, else email; null if there is no owner) */
    owner_name: string | null
    /** Owner (the user who wrote the first version) */
    created_user_uid: string | null
    created_at: string
    /** Time of this version (pass it as base_created_at of PUT) */
    updated_at: string
}

/** One row of GET /maps (the user's own maps and shared maps, newest first) */
export interface MapSummary {
    uid: string
    name: string
    /** Number of layers placed (including invisible ones) */
    layer_count: number
    /**
     * Marker of the list row: legend symbols of up to three visible layers, from the front (the map-specific style if there is one). It is only the summary from LegendSymbolOf,
     * so even for other people's layers the style itself is not exposed. opacity is multiplied by the map item's opacity. Missing layers and layers that cannot make a symbol are skipped.
     * When empty, a map picture is shown.
     */
    symbols: LegendSymbol[]
    /** SHA-256 of the cover image (if present, the row marker is the cover; null if none) */
    cover: string | null
    /** Access seen by the current user */
    access: TargetAccess
    /** Owner */
    owner_uid: string | null
    /** Owner's name (display name, else email) */
    owner_name: string | null
    created_at: string
    updated_at: string
}

/** Body of POST /maps (also used by "save as") */
export interface MapCreateRequest {
    name: string
    /** Only visible layers (the user's own; admins may use others'). Otherwise 400 invalid_layers. */
    layers: MapLayerItem[]
    basemap?: string | null
    view?: MapViewState | null
}

/** Body of PUT /maps/:uid (partial update). No new version is added if nothing changes. */
export interface MapUpdateRequest {
    /** The version that was loaded (MapDoc.updated_at). 409 conflict if it differs from the live one. */
    base_created_at: string
    name?: string
    layers?: MapLayerItem[]
    basemap?: string | null
    view?: MapViewState | null
}

/** Body of POST /maps/:uid/duplicate */
export interface MapDuplicateRequest {
    /** "Copy of <original name>" when omitted */
    name?: string
}

export type MapErrorReason =
    | "invalid_body"
    | "invalid_name"
    /** Wrong shape of layers, too many, the same layer twice, or an invisible layer (detail has the invisible uids) */
    | "invalid_layers"
    /** A style in layers fails validation (detail has { layer_uid, issues }, issues being StyleIssue[]; absent if the shape is wrong) */
    | "invalid_style"
    | "invalid_basemap"
    | "invalid_view"
    /** The cover image is not WebP, is broken, or has a side over 256px */
    | "invalid_image"
    /** The cover image exceeds the byte limit */
    | "image_too_large"
    /** base_created_at differs from the live version (another tab saved first) */
    | "conflict"
    /** The same map is being saved concurrently */
    | "busy"
    /** Cannot be edited with view-only sharing (duplicate it to make it the user's own) */
    | "not_editable"
    /** Visible, but the user is neither the owner nor an admin (delete, change sharing, view sharing) */
    | "not_owner"
    /** The map's style cannot be built yet (no layers placed, or none visible). For refreshing raster tiles and regenerating the URL. */
    | "no_raster_style"
    /** The URL id is set to the map uid (map_raster_url: map_uid in app.yaml), so the raster tile URL cannot be regenerated */
    | "raster_url_fixed"

/**
 * Response of GET /maps/:uid/raster (raster tiles of the map). Owner and admins only
 * (SECURITY (layer visibility): giving public_id to people the map is shared with would show even the layers hidden for them in the map image).
 * The responses of POST /maps/:uid/raster/refresh (refresh the image = raise cache_buster) and /raster/regenerate (regenerate the URL) have the same shape.
 */
export interface MapRasterInfo {
    /** Whether tile-server can render rasters (whether RENDER_URL is set) */
    enabled: boolean
    /** Start of the image URL (`<tile-server /maps>/<public_id>/{z}/{x}/{y}`; the screen appends the extension and @2x). null if the style has not been sent yet. */
    tile_url: string | null
    /** Version of the image cache (raised when the map is saved or the image is refreshed) */
    cache_buster: string | null
    /** How the URL id is decided (map_raster_url in app.yaml). It cannot be regenerated if map_uid. */
    url_id: MapRasterUrl
}
