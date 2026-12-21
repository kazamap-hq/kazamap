// Response types of public links (/p/<token>, openable without signing in)

import type { LonLatBoxes } from "../helpers/lonlat_box"
import type { Layer } from "./layers"
import type { MapSettings } from "./map"
import type { MapLayerItem, MapViewState } from "./maps"

/**
 * SECURITY (public link exposure): only the layer fields the public screen needs to draw. The API never includes the owner's name, email, uid, SQL, source table, tags,
 * access, or export settings (the web UI fills the omitted fields with empty values so the screen can use the Layer shape). The uid also appears in tile URLs.
 * When changing: do not add fields that reveal who owns the layer or how its data is queried.
 */
export type PublicLayer = Pick<Layer,
    "uid" | "name" | "style" | "color" | "layer_id" | "tile_url" | "source_layer" | "label_columns" | "key_property" | "key_kind"
    | "geom_column" | "geom_type" | "srid" | "overview" | "updated_at">

/** Response of GET /public/maps/:token and /public/layers/:token */
export interface PublicView {
    kind: "map" | "layer"
    name: string
    /** Item order (same as layers of the map; layers that cannot be given and missing layers are not included) */
    items: MapLayerItem[]
    layers: PublicLayer[]
    /** basemap id of the map (the screen default if none). null for a layer's public link. */
    basemap: string | null
    /** Saved view (the screen default if none) */
    view: MapViewState | null
    /** Extent taken with the owner's privileges when the layer's public link was created (or regenerated); null if none (maps use view). The screen fits to it on opening. */
    extent: LonLatBoxes | null
    /** Whether a cover image exists (readable with GET /public/:token/cover; used as the OGP image) */
    cover: boolean
    /** Basemap and font settings (GET /system/map cannot be read without signing in, so they are included here) */
    settings: MapSettings
}
