// Types of the layers service: saved layers (data source, style, tile settings, seed and export, column stats).

import type { LonLatBoxes } from "../helpers/lonlat_box"
import type { KazaLayer, StyleIssue } from "@kazamap/style"
import type { QueryErrorReason } from "./queries"
import type { TargetAccess } from "./shares"
import type { LayerVisibility } from "./index"
import type { RowsFilter, RowsKeyKind, TableLayerErrorReason, TableOverviewLevel, TableOverviewSetting } from "./tables"

/** Maximum length of a layer name (same as saving from the query tab) */
export { QUERY_LAYER_NAME_MAX_LENGTH as LAYER_NAME_MAX_LENGTH } from "./queries"
/** Maximum length and number of tags (same as table tags) */
export { TABLE_TAG_MAX_LENGTH as LAYER_TAG_MAX_LENGTH, TABLE_TAGS_MAX as LAYER_TAGS_MAX } from "./tables"

/** Maximum number of style sublayers (keeps map_layers from growing with a huge JSON) */
export const LAYER_STYLE_MAX_LAYERS = 100

/** Where the data comes from (map_layers.source_kind). table: the api builds SQL from a table; query: the user's SQL */
export type LayerSourceKind = "table" | "query"
export const LAYER_SOURCE_KINDS: LayerSourceKind[] = ["table", "query"]

/** Where the layer was created from (properties.source). A hint for list filtering and for which screen to return to */
export type LayerOrigin = "query_tab" | "table_map" | "sql_panel" | "duplicate"
export const LAYER_ORIGINS: LayerOrigin[] = ["query_tab", "table_map", "sql_panel", "duplicate"]

/**
 * The saved style (map_layers.style; the {type, style} shape of the column comment). Sublayers are in kazamap format
 * and carry no source / source-layer (the layer itself is the source; resolved by ToMaplibreLayers).
 */
export interface LayerStyle {
    type: "kazamap"
    style: { version: 1, layers: KazaLayer[] }
}

/** The source (data origin) of POST /layers and PUT /layers/:uid */
export type LayerSourceRequest =
    | {
        kind: "table"
        table_uid: string
        /** Name of the geometry column (one of geom_columns) */
        geom_column: string
        /** Filter (RowsFilter, same shape as the grid, ANDed). Becomes the WHERE clause. */
        filter?: RowsFilter[] | null
    }
    | {
        kind: "query"
        sql: string
        /** Which result column (0-based) holds the geometry (same as POST /queries/layer; column names can repeat, so it is given by position) */
        geom_column: number
        /** The open table (recorded only). Optional. */
        table_uid?: string | null
        /**
         * search_path used to run the SQL (same as QueryRunRequest.search_path). When null or omitted, the default at creation time is resolved and saved
         * (so the api and the tile-server do not drift apart on the default).
         */
        search_path?: string[] | null
    }

/**
 * Maximum zoom baked by the automatic seed in cache mode (properties.auto_seed_max_zoom in map_layers, map_configs in the tile-server).
 * 0 to LAYER_AUTO_SEED_MAX_ZOOM; false means no automatic seed for this layer; null means the tile-server default
 * (TILE_AUTO_SEED_MAX_ZOOM; none if unset). Query layers only (table layers are always direct, so automatic seed has no effect).
 */
export type LayerAutoSeedMaxZoom = number | false | null
export const LAYER_AUTO_SEED_MAX_ZOOM = 24

/**
 * Settings of the automatic PMTiles re-export (properties.auto_pmtiles in map_layers, map_configs in the tile-server).
 * Every time the cache generation changes, z0 to max_zoom (over the data extent) is written under a fixed name (latest.pmtiles) that points to the newest; the previous generation is deleted.
 * destination is the name of an output destination (s3 or dir; download cannot be used); null is the default (the tile-server serves GET /pmtiles/:layer_id/latest.pmtiles).
 * A null setting means no export (there is no env default). Query layers only. Setting or changing it needs export permission (export.access) and the destination's access.
 */
export interface LayerAutoPmtilesSetting {
    max_zoom: number
    destination: string | null
    /**
     * Shape for also exporting image (raster) PMTiles. Written next to the MVT with the same zooms and destination; the newest is `latest{@2x}{-c64}.{format}.pmtiles`.
     * Omitted or null means MVT only.
     */
    raster?: LayerRasterShape | null
}

/** Image tile formats (JPEG is not offered) */
export const LAYER_RASTER_FORMATS = ["png", "webp"] as const
export type LayerRasterFormat = typeof LAYER_RASTER_FORMATS[number]
/** Maximum resolution (up to @4x; same as MAX_RATIO of the tile-server) */
export const LAYER_RASTER_MAX_RATIO = 4
/** Range of the palette size (PNG only) */
export const LAYER_RASTER_COLORS_RANGE = [2, 256] as const

/** Shape of image tiles (raster of automatic seed and automatic export; same as RasterVariant of the tile-server) */
export interface LayerRasterShape {
    format: LayerRasterFormat
    /** 1 to LAYER_RASTER_MAX_RATIO */
    ratio: number
    /** Palette size for PNG (null is full color; always null for WebP) */
    colors: number | null
}

/** Parses the image tile shape in a request body. Omitted gives undefined, null gives null, a bad shape gives "invalid" (ratio defaults to 1, colors to null). */
export const ParseLayerRasterShape = (v: unknown): LayerRasterShape | null | undefined | "invalid" => {
    if (v === undefined) { return undefined }
    if (v === null) { return null }
    if (typeof v !== "object" || Array.isArray(v)) { return "invalid" }
    const o = v as Record<string, unknown>
    if (Object.keys(o).some(k => !["format", "ratio", "colors"].includes(k))) { return "invalid" }
    if (!LAYER_RASTER_FORMATS.includes(o.format as LayerRasterFormat)) { return "invalid" }
    const ratio = o.ratio ?? 1
    if (!Number.isInteger(ratio) || (ratio as number) < 1 || (ratio as number) > LAYER_RASTER_MAX_RATIO) { return "invalid" }
    const colors = o.colors ?? null
    if (colors !== null) {
        if (o.format !== "png" || !Number.isInteger(colors) || (colors as number) < LAYER_RASTER_COLORS_RANGE[0] || (colors as number) > LAYER_RASTER_COLORS_RANGE[1]) {
            return "invalid"
        }
    }
    return { format: o.format as LayerRasterFormat, ratio: ratio as number, colors: colors as number | null }
}
export const LAYER_AUTO_PMTILES_MAX_ZOOM = 24

/**
 * How a layer is simplified. Controls properties.simplify in map_layers and map_configs.simplify in the tile-server.
 * "coverage" is for tiling polygons (municipalities, lots, grid squares, ...): polygons touching the tile extent are simplified together
 * with ST_CoverageSimplify, which prevents gaps and overlaps along shared edges. Non-polygon rows (points, lines) use the default simplification; zoomed-out views are heavy.
 * If the DB's GEOS is older than 3.12, the tile-server falls back to the default (Layer.simplify.effective is "default"). null is the default (preserveCollapsed of ST_Simplify).
 * Usable for both table layers and query layers. Changing it does not rebuild the layer (the tile-server only bumps cache_buster).
 */
export type LayerSimplify = "coverage"
export const LAYER_SIMPLIFY_VALUES: LayerSimplify[] = ["coverage"]

/**
 * Zoom overview: whether to draw zoomed-out levels (z0 to 9) with per-grid counts (low-zoom layers, called levels).
 * setting is the saved value (TableOverviewSetting; null is automatic: on when the estimated row count exceeds 50,000).
 * levels are the levels in the tile-server (null if none or they could not be built; the real data is then drawn at all zooms). For both table and query layers.
 */
export interface LayerOverview {
    setting: TableOverviewSetting | null
    levels: TableOverviewLevel[] | null
}

/** Simplification setting and what the tile-server actually uses */
export interface LayerSimplifyState {
    /** Saved value (null is the default) */
    setting: LayerSimplify | null
    /** What the tile-server uses ("default" is the default; "coverage" falls back to "default" if the DB's GEOS is old). null if it could not be queried. */
    effective: LayerSimplify | "default" | null
}

/** Body of POST /layers */
export interface LayerCreateRequest {
    name: string
    source: LayerSourceRequest
    /** Null when omitted (the web UI draws with its default style). MapLibre-format sublayers are accepted and converted to kazamap format before saving. */
    style?: LayerStyle | null
    /** Derived from the source kind when omitted (table -> table_map, query -> query_tab) */
    origin?: LayerOrigin
    /** Automatic seed zoom (query layers only; a non-null value for a table layer gives 400 invalid_auto_seed). null when omitted. */
    auto_seed_max_zoom?: LayerAutoSeedMaxZoom
    /** Shape of the image baked after the MVT by automatic seed (query layers only; null when omitted, meaning MVT only) */
    auto_seed_raster?: LayerRasterShape | null
    /** Automatic PMTiles re-export (query layers only; null when omitted, meaning off) */
    auto_pmtiles?: LayerAutoPmtilesSetting | null
    /** How to simplify (LayerSimplify; null when omitted, meaning the default) */
    simplify?: LayerSimplify | null
    /** Zoom overview (TableOverviewSetting; null when omitted, meaning automatic) */
    overview?: TableOverviewSetting | null
    /** Columns put into tiles (Layer.tile_columns; null when omitted, meaning all columns). A name missing from the data's result gives 400 invalid_tile_columns. */
    tile_columns?: string[] | null
}

/** Body of PUT /layers/:uid (partial update) */
export interface LayerUpdateRequest {
    /** The version that was loaded (Layer.updated_at). If it differs from the live one, 409 conflict */
    base_created_at: string
    name?: string
    style?: LayerStyle | null
    /** Replaces the data (layer_id and URL stay; the kind can change too). Even when omitted, the layer is rebuilt if the table structure changed. */
    source?: LayerSourceRequest
    /** Tags (for list filtering; an empty array clears them). Tags alone do not call the tile-server. */
    tags?: string[]
    /**
     * Automatic seed zoom (query layers only). Alone, it does not rebuild the tile-server layer; if the zoom changes, an automatic seed of the current generation is queued right away.
     * Cleared when source is switched to a table.
     */
    auto_seed_max_zoom?: LayerAutoSeedMaxZoom
    /** Shape of the automatic seed image (null goes back to MVT only). Alone, only the setting is sent, and if it changes the image of the current generation is baked again. Cleared when source is switched to a table. */
    auto_seed_raster?: LayerRasterShape | null
    /**
     * Automatic PMTiles re-export (query layers only; null stops it). Alone, it does not rebuild the tile-server layer; if the setting changes, an export of the current generation is
     * queued right away. Cleared when source is switched to a table. Anyone who can update the layer can stop it; only a user with export permission can set or change it.
     */
    auto_pmtiles?: LayerAutoPmtilesSetting | null
    /** How to simplify (LayerSimplify; null goes back to the default). Alone, it does not rebuild the tile-server layer (cache_buster is bumped if it changes). */
    simplify?: LayerSimplify | null
    /** Zoom overview (null goes back to automatic). Alone, the tile-server layer is not rebuilt; levels are created or removed. */
    overview?: TableOverviewSetting | null
    /**
     * Columns put into tiles (Layer.tile_columns; null goes back to all columns; owner and admin only). Alone, it does not rebuild the tile-server layer (cache_buster is bumped if it changes).
     * A name missing from the data's result gives 400 invalid_tile_columns.
     */
    tile_columns?: string[] | null
    /**
     * When true, rebuilds from the saved source even if source is omitted, and records again the role that reads the data
     * (the web UI's "save again with the current role": the owner's current role, or the owner's role when an admin fixes it. Fixes a layer with Layer.role_reselect_required).
     */
    resave_role?: boolean
    /**
     * When true, rebuilds from the saved source even if source is omitted (even if the source table's structure did not change; owner and admin only).
     * The tile-server rebuilds with bump_cache_buster (the cache is rebuilt and ?v= changes). Used by the web UI's "refresh structure" (re-reads columns and rebuilds the tile cache).
     * Because it rebuilds, it also records the role that reads the data again, as when table.status = changed triggers a rebuild.
     */
    rebuild?: boolean
}

/** Body of POST /layers/:uid/duplicate */
export interface LayerDuplicateRequest {
    /** When omitted, "<original name> copy" */
    name?: string
    /** When omitted, the original style (the map drawer's "save as a new layer" passes the edited style) */
    style?: LayerStyle | null
}

/** The saved data source */
export type LayerSource =
    | { kind: "table", table_uid: string, geom_column: string, filter: RowsFilter[] | null }
    /** search_path: the saved order. null is a layer created before search_path was saved (it runs with the connection default). */
    /**
     * sql: null for a recipient of a shared layer for whom "hide SQL" was chosen (owner and admin always get the text).
     * When it is hidden, duplicating is not possible either (403 sql_hidden).
     */
    | { kind: "query", sql: string | null, geom_column: string, table_uid: string | null, search_path: string[] | null }

/**
 * State of the source table (table layers only; null for query layers)
 * - ok
 * - changed: the column structure (structure_hash) or the name changed since saving. A PUT rebuilds the layer.
 * - untracked: disappeared or was renamed after a scan (a rescan is needed; shown as "the source table can no longer be tracked")
 * - deleted: the scan recorded that it is gone (shown as "the source table is gone")
 * - not_visible: not visible with the current effective role (privileges were removed)
 */
export type LayerTableStatus = "ok" | "changed" | "untracked" | "deleted" | "not_visible"

/** The last automatic seed (auto_seed in the tile-server layer row). When nothing was baked because a limit was exceeded: status error and error_message */
export interface LayerAutoSeedRun {
    job_uid: string
    /** building | active | error */
    status: string
    max_zoom: number
    error_message: string | null
    built_at: string | null
    created_at: string
}

/** The last automatic seed of the image (auto_raster_seed in the tile-server layer row) */
export interface LayerAutoRasterSeedRun extends LayerAutoSeedRun {
    raster: LayerRasterShape
}

/** Automatic seed setting and state (query layers only) */
export interface LayerAutoSeed {
    /** Saved value */
    max_zoom: LayerAutoSeedMaxZoom
    /** Saved image shape (null means MVT only) */
    raster: LayerRasterShape | null
    /** From the tile-server row (null if it could not be queried) */
    server: {
        /** Value resolved down to the default (null means off) */
        effective_max_zoom: number | null
        /** The tile-server's decision (for an auto query layer it depends on the row count; with direct, automatic seed has no effect; null while the layer is being built) */
        strategy: "direct" | "cache" | null
        last: LayerAutoSeedRun | null
        /** The last automatic seed of the image */
        raster_last: LayerAutoRasterSeedRun | null
    } | null
}

/** One automatic export run (auto_pmtiles_last and auto_pmtiles_latest in the tile-server layer row) */
export interface LayerAutoPmtilesRun {
    job_uid: string
    /** building | active | error */
    status: string
    generation: number
    max_zoom: number
    destination: string | null
    /** Key inside the destination (s3, dir) */
    location: string | null
    /** Default is /pmtiles/:layer_id/latest.pmtiles (served from the same origin as the UI, like the list of manual exports); for s3 and dir it is an absolute URL if base_url is registered */
    tile_url: string | null
    tile_count: number | null
    error_message: string | null
    built_at: string | null
    created_at: string
}

/** Automatic PMTiles re-export setting and state (query layers only) */
export interface LayerAutoPmtiles {
    /** Saved value (null means off) */
    setting: LayerAutoPmtilesSetting | null
    /** From the tile-server row (null if it could not be queried) */
    server: {
        strategy: "direct" | "cache" | null
        /** The last one queued (status error if a limit was exceeded) */
        last: LayerAutoPmtilesRun | null
        /** The last one finished (what latest.pmtiles contains) */
        latest: LayerAutoPmtilesRun | null
        /** The last queued and last finished image PMTiles (what latest{@2x}{-c64}.{format}.pmtiles contains) */
        raster_last: LayerAutoPmtilesRun | null
        raster_latest: LayerAutoPmtilesRun | null
    } | null
}

/** One row of GET /layers, and the response of GET /layers/:uid, POST and PUT */
export interface Layer {
    /** uid in map_layers (= layer_id of the tile-server) */
    uid: string
    name: string
    source: LayerSource
    origin: LayerOrigin | null
    style: LayerStyle | null
    /** Color of the list heading (derived from the style; null if it cannot be decided) */
    color: string | null
    layer_id: string
    /** With ?v=cache_buster (without ?v= if the tile-server could not be queried) */
    tile_url: string
    source_layer: string
    /**
     * Columns held by the label points of polygons (label_columns in the tile-server). null means there is no point layer. The UI places polygon labels
     * as points (`<source_layer>:label`) only when all columns used by the style's labels are here (CanUseLabelPoints).
     */
    label_columns: string[] | null
    /**
     * Columns put into tiles (null is all columns; an empty array means no attributes). The geometry column is not listed (always included). The key of a table layer (key_property)
     * is always included (not listed here). Columns that disappear after the data is replaced are dropped silently, and fills or labels that use a dropped column stop appearing
     * (the columns of label points are limited to this list too).
     */
    tile_columns: string[] | null
    /** Property name of the key used when clicking a feature (table layers with a key only) */
    key_property: string | null
    key_kind: RowsKeyKind | null
    geom_column: string
    geom_type: string | null
    srid: number | null
    /** Source table (table layers, and query layers that recorded table_uid). The name is null if it is not visible. */
    table: { uid: string, table_schema: string | null, table_name: string | null, status: LayerTableStatus | null } | null
    /** Tags (for list filtering; an empty array if none) */
    tags: string[]
    /** Automatic seed (query layers only; null for table layers) */
    auto_seed: LayerAutoSeed | null
    /** Automatic PMTiles re-export (query layers only; null for table layers) */
    auto_pmtiles: LayerAutoPmtiles | null
    /** Simplification (both table and query layers) */
    simplify: LayerSimplifyState
    /** Zoom overview (both table and query layers) */
    overview: LayerOverview
    /**
     * Time of the last failed rebuild (null once it succeeds). The previous generation keeps being served after a failure, so the UI shows "could not rebuild; the previous contents remain"
     * (e.g. after privileges were removed or after switching to strict mode). Null if it could not be queried.
     */
    rebuild_failed_at: string | null
    /**
     * In strict mode, the layer is not being served because no role was recorded (a self layer created earlier by a user without a role; tiles give 403 role_required).
     * The UI shows "choose the role again and save". A PUT without a source rebuilds with the current role and records it.
     * false if the tile-server could not be queried.
     */
    role_reselect_required: boolean
    /** Number of maps that contain this layer (anyone's maps; GET /layers/:uid only, not in the list) */
    used_in_maps?: number
    /** SHA-256 of the cover image (null if none; read with GET /layers/:uid/cover?v=<this>) */
    cover: string | null
    /**
     * Whether tile delivery is public or private in strict mode (visibility in the tile-server). Private tiles need a token (POST /tile_tokens).
     * It changes through PUT visibility (owner and admin) or when a public link is created. null if the tile-server could not be queried.
     */
    visibility: LayerVisibility | null
    /** The caller's access (owner is the owner and admin; edit can change only name, style and tags; view can only duplicate) */
    access: TargetAccess
    /** Owner's name (display name; the email address if none) */
    owner_name: string | null
    created_user_uid: string | null
    created_at: string
    /** Time of this version (pass it as base_created_at of PUT) */
    updated_at: string
}

/**
 * Response of POST /tile_tokens. SECURITY (tile access): with required: false (simple mode, or the api has no signing key), tokens is empty and tiles carry no token.
 * tokens holds only the layer_ids that passed the access check (the others are left out). exp is the token expiry (UNIX seconds; fetch again before it).
 */
export interface TileTokenResponse {
    required: boolean
    exp: number | null
    tokens: Record<string, string>
}

/** One of the caller's own maps in GET /layers/:uid/maps */
export interface LayerMapRef {
    uid: string
    name: string
    /** The map has its own look (the item's style differs from the layer's style). Editing the layer does not change this map's look. */
    own_style: boolean
}

/**
 * GET /layers/:uid/maps: the maps that contain this layer. Owner or admin only (others get 403 not_owner; a missing layer is 404).
 * Names and uids are returned only for the caller's own maps (admins too, as in the map list). Other people's maps are only counted. Deleted maps are not counted.
 * "Usage" is maps.length + others.count. The number whose look changes when pressed is the maps without own_style (the open map is looked up by the web UI).
 */
export interface LayerMapsResult {
    /** The caller's own maps (most recently updated first) */
    maps: LayerMapRef[]
    /** Number of other people's maps, and how many of them have their own look */
    others: { count: number, own_style: number }
}

export type LayerErrorReason =
    | TableLayerErrorReason
    | QueryErrorReason
    /** The layer exists, but the caller is neither owner nor admin (GET /layers/:uid/maps, DELETE, sharing; other cases stay 404). The existence is not hidden because the caller is someone the layer is shared with. */
    | "not_owner"
    /** The cover image is not WebP, is broken, or a side exceeds 256px */
    | "invalid_image"
    /** The cover image exceeds the byte limit */
    | "image_too_large"
    /** Cannot be edited with a view-only share (duplicate it to make it your own). Even with an edit share, the data (source, automatic seed, export, simplification, re-recording the role) cannot be changed. */
    | "not_editable"
    /** A layer shared with "hide SQL" chosen cannot be duplicated */
    | "sql_hidden"
    /** In strict mode, the viewer's current role cannot read the shared layer (detail has a ShareBlockReason) */
    | "blocked_for_role"
    | "invalid_body"
    | "invalid_name"
    | "invalid_source"
    /** visibility of PUT /layers/:uid/visibility is neither public nor private */
    | "invalid_visibility"
    /** ?srid= of GET /layers/:uid/datasource is not a positive integer */
    | "invalid_srid"
    /** The style cannot be normalized or validated (detail has StyleIssue[]) */
    | "invalid_style"
    /** Tags are not an array of strings, are empty, too long, or too many */
    | "invalid_tags"
    /** The automatic seed zoom is not 0 to 24, false or null, or it was given for a table layer */
    | "invalid_auto_seed"
    /** The automatic export setting is not { max_zoom: 0 to 24, destination: string | null }, or it was given for a table layer */
    | "invalid_auto_pmtiles"
    /** The simplification is neither "coverage" nor null */
    | "invalid_simplify"
    /** The zoom overview is not "on", "off" or null */
    | "invalid_overview"
    /** A user without export permission (including the destination's access) tried to change the data of a layer that has automatic PMTiles export (403; it can be saved after stopping it) */
    | "auto_pmtiles_forbidden"
    /** base_created_at differs from the live one (someone else or another tab saved first) */
    | "conflict"
    /** The same layer is being saved at the same time */
    | "busy"
    /** The layer's owner does not exist (deleted). The data is built with the owner's privileges, so rebuilding and stats are impossible. */
    | "owner_unavailable"
    /** Seed and export are not allowed (export.access in app.yaml) */
    | "export_forbidden"
    /** The layer's source table is not visible with the requester's effective role (gone or privileges removed). Bulk export of it is not allowed. */
    | "table_not_visible"
    /** The destination is not registered in the tile-server or cannot be used for seed */
    | "destination_not_found"
    /** The destination's own access does not allow it */
    | "destination_forbidden"

// ---- Seed and export ----

/**
 * export.access in app.yaml: the same shape as sql_access plus granted. admin when omitted.
 * granted means admin plus users to whom an admin gave export permission (properties.export_granted of users).
 */
export type ExportAccess = "none" | "admin" | "user" | "granted"
export const EXPORT_ACCESS_VALUES: ExportAccess[] = ["none", "admin", "user", "granted"]

/**
 * One row of GET /layers/:uid/destinations: the output destinations registered in the tile-server's destinations.yaml that this user can use.
 * By default those usable for seed; with `?usage=pmtiles`, those usable for PMTiles export.
 */
export interface LayerDestination {
    name: string
    /** s3 | dir | download (download is for PMTiles only, so it is not in the seed list) */
    type: string
}

/** What a destination is used for (usages of the tile-server's GET /destinations) */
export type LayerDestinationUsage = "seed" | "pmtiles"
export const LAYER_DESTINATION_USAGES: LayerDestinationUsage[] = ["seed", "pmtiles"]

/** Body of POST /layers/:uid/seed (passed as is to POST /layers/:id/seed of the tile-server) */
export interface LayerSeedRequest {
    min_zoom?: number
    max_zoom: number
    /**
     * One [west, south, east, north] (EPSG:4326) or an array of 1 to 2 boxes. A box with west > east or east > 180 is treated as crossing the antimeridian
     * and the tile-server splits it into two. When omitted, the whole layer (the data extent).
     */
    bbox?: [number, number, number, number] | LonLatBoxes
    /** Values of the dynamic filter (params_schema) */
    params?: Record<string, unknown>
    /** Number of parallel bake workers (1 to TILE_SEED_MAX_THREADS of the tile-server; TILE_SEED_CONCURRENCY when omitted). The tile-server may reduce the actual number depending on how busy the pool is. */
    threads?: number
    /** Name of the destination (GET /layers/:uid/destinations). When omitted, the tile-server's LocalFS (the serving cache). */
    destination?: string
    /** sync by default. The web UI starts with async and watches GET /layers/:uid/jobs/:job_uid. */
    mode?: "sync" | "async"
    /** Bake images (raster). Omitted or pbf is MVT. A map's seed (POST /maps/:uid/seed) is png (default) or webp. */
    format?: "pbf" | LayerRasterFormat
    /** Image resolution (1 to 4; 1 when omitted) */
    ratio?: number
    /** Palette size of the image (PNG only; 2 to 256; full color when omitted) */
    colors?: number
}

/**
 * Body of POST /layers/:uid/export/pmtiles, passed to the tile-server's POST /layers/:id/export/pmtiles.
 * The api always uses async (PMTiles has no way to stream progress, and sync would be cut by the 60-second limit of the front proxy). Cache layers only (the tile-server answers 409 for direct).
 */
export interface LayerPmtilesRequest {
    min_zoom?: number
    /** The tile-server default (14) when omitted */
    max_zoom?: number
    /**
     * Name of the destination (GET /layers/:uid/destinations?usage=pmtiles). When omitted, the file goes to the tile-server's PMTILES_DIR and is served by an unauthenticated GET /pmtiles.
     * download is fetched by the requester with GET /layers/:uid/jobs/:job_uid/file.
     */
    destination?: string
    /** Raster PMTiles. Omitted or pbf is MVT. */
    format?: "pbf" | "png" | "webp"
    /** Raster resolution (1 to 4; 1 when omitted) */
    ratio?: number
    /** Raster palette size (PNG only; 2 to 256; full color when omitted) */
    colors?: number
}

/**
 * One entry of the layer_seeds records (the api's records plus the tile-server job row), newest first.
 * job is the row of the tile-server's GET /layers/:id/jobs/:job_uid (status: building / active / error, phase, counts, location). null if it could not be fetched.
 */
interface LayerJobEntry<R> {
    job_uid: string
    /** null for a map's row (map_uid is set) */
    layer_uid: string | null
    map_uid?: string
    created_at: string
    /** The requester (display_name is null for a deleted user) */
    requested_by: { uid: string, display_name: string | null } | null
    request: R
    via_api_key: boolean
    job: Record<string, unknown> | null
}
/** One entry of GET /layers/:uid/seeds */
export type LayerSeedJob = LayerJobEntry<LayerSeedRequest>
/** One entry of GET /layers/:uid/exports (a PMTiles export) */
export type LayerPmtilesJob = LayerJobEntry<LayerPmtilesRequest>

/** Response of GET /layers/:uid/extent: 1 to 2 EPSG:4326 boxes (2 if it crosses the antimeridian). null if it cannot be obtained. */
export interface LayerExtent {
    extent: LonLatBoxes | null
}

/** detail of invalid_style */
export type LayerStyleErrorDetail = StyleIssue[]

// ---- Columns for styling and stats ----

/**
 * How a layer column's values appear in tiles (MVT; ST_AsMVT decides by the type oid)
 * - integer: int2 / int4 / int8 (integers), float: float4 / float8 (numbers), boolean
 * - decimal: numeric (aggregated as a number, but a string in tiles; style expressions read it with to-number)
 * - string: any other type (a string in tiles)
 * - other: jsonb (expanded per key in MVT). Cannot be used for styling.
 */
export type LayerColumnKind = "integer" | "float" | "decimal" | "boolean" | "string" | "other"
/** Columns that can be classed into steps (aggregable as numbers) */
export const LAYER_NUMERIC_COLUMN_KINDS: LayerColumnKind[] = ["integer", "float", "decimal"]
/**
 * Columns that cannot be used as categories (unique, match). float cannot be compared by value equality: match labels for numbers are integers only, so values are compared as strings,
 * but float4 becomes a 32-bit float in tiles (0.1 -> 0.10000000149011612), and float8 differs between PG and JS in where exponent notation starts (1e+16 vs 10000000000000000).
 * Steps and smooth interpolation can be used.
 */
export const LAYER_NO_CATEGORY_COLUMN_KINDS: LayerColumnKind[] = ["float", "other"]

/** One row of GET /layers/:uid/columns (columns that go into the tile properties; geometry and key columns are excluded) */
export interface LayerColumn {
    name: string
    /** Type name from format_type() */
    type: string
    kind: LayerColumnKind
}

/**
 * GET /layers/:uid/datasource (for the CartoCSS .mml of the style export). columns is the same as GET /layers/:uid/columns.
 * sql is for query layers only: the same built SQL that is passed to the tile-server (duplicate column names renamed, geography -> geometry, other geometry columns dropped).
 */
export interface LayerDatasource {
    columns: LayerColumn[]
    sql: string | null
    /** proj4text of the SRID from ?srid= in spatial_ref_sys (srs of the .mml; null if missing or not passed) */
    proj4: string | null
}

/** Classification method. quantile: equal counts, equal: equal intervals, jenks: natural breaks (Jenks), unique: categories (most frequent first) */
export type LayerStatsMethod = "quantile" | "equal" | "jenks" | "unique"
export const LAYER_STATS_METHODS: LayerStatsMethod[] = ["quantile", "equal", "jenks", "unique"]
/** Range of the number of classes (quantile / equal / jenks) */
export const LAYER_STATS_MIN_CLASSES = 2
export const LAYER_STATS_MAX_CLASSES = 10
/** Maximum number of categories (unique; the rest is "other") */
export const LAYER_STATS_MAX_CATEGORIES = 20
/** Jenks is computed in the api (TypeScript). Maximum number of values fetched from PG for it */
export const LAYER_STATS_JENKS_MAX_VALUES = 5000

/** Body of POST /layers/:uid/stats */
export interface LayerStatsRequest {
    column: string
    method: LayerStatsMethod
    /** Number of classes (quantile / equal / jenks) or of categories (unique) */
    classes: number
}

/** Response of POST /layers/:uid/stats */
export interface LayerStatsResult {
    column: string
    method: LayerStatsMethod
    /** Number of values counted (rows with a geometry and a non-NULL value; if sampled, the number within the sample) */
    count: number
    /** Minimum and maximum of a numeric column (null for unique) */
    min: number | null
    max: number | null
    /**
     * Class boundaries (ascending, no duplicates, greater than min). A boundary value belongs to the class above it (same as MapLibre step).
     * The number of classes is breaks.length + 1 (fewer than classes when the values are skewed).
     */
    breaks?: number[]
    /** unique: values and counts, most frequent first (integer columns give numbers; others give the PG text form, same as the string in tiles) */
    values?: { value: string | number, count: number }[]
    /** unique: count of values that did not fit in values ("other") */
    other_count?: number
    /** Sampled (TABLESAMPLE, or cut at the Jenks value limit) */
    sampled: boolean
}
