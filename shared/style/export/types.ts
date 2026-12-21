// Input and output types for style export. A complete MapLibre style is built first (maplibre.ts), and the other targets (mapbox-json, Flutter / React Native, CartoCSS) take it as input

import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec"
import type { BasemapDefinition } from "../../types/map"
import type { MapViewState } from "../../types/maps"
import type { LayerColumnKind, LayerStyle } from "../../types/layers"
import type { RowsFilter } from "../../types/tables"
import type { OverviewLevelSource } from "../overview"

/** One layer to export (built by the caller from a row of the API's GET /layers) */
export interface ExportLayer {
    /** uid of map_layers */
    uid: string
    name: string
    /**
     * The API's tile_url (with ?v=; made absolute with ExportOptions.origin if relative). When a PMTiles export is the tile source,
     * `pmtiles://<URL of the PMTiles>` (goes in the source's url; the screen builds it from tile_url in the export records)
     */
    tile_url: string
    source_layer: string
    /** Sublayers in kazamap format (the saved style; for a layer whose style is null, the caller supplies the same initial style as on screen) */
    style: readonly unknown[]
    /** Whether it can be drawn on a map (false if the source table is deleted, untracked or not visible; IsLayerDrawable) */
    drawable: boolean
    /** Attribution of the data. Goes in the source's attribution */
    attribution?: string
    /** Where the data comes from (written into the CartoCSS .mml Datasource; without it the Datasource is left out with a warning) */
    data?: ExportLayerData
    /**
     * Zoomed-out overview levels. Only finished levels (the caller builds them from Layer.overview.levels). color is the layer's color (the shading of the heatmap).
     * If ExportOptions.overview is true, the level sources and heatmap layers are added and the real layer starts from the zoom above them (same as on screen; overview.ts)
     */
    overview?: { levels: readonly OverviewLevelSource[], color: string }
    /**
     * MVT layer of label points for polygons (`<source_layer>:label`). If present, symbols that do not follow a line are also placed on the point layer (SplitPolygonLabels).
     * Set only when the tile-server layer's label_columns has every column the labels use (CanUseLabelPoints)
     */
    label_source_layer?: string
}

/**
 * Where a layer's data comes from (from source, table and srid of a GET /layers row).
 * table: a table with a filter (becomes the WHERE); query: the user's SQL (search_path is the saved list; null for layers made before it was saved)
 */
export type ExportLayerData = (
    | { kind: "table", schema: string, table: string, geom_column: string, srid: number | null, filter: readonly RowsFilter[] | null }
    | {
        kind: "query", sql: string, geom_column: string, srid: number | null, search_path: readonly string[] | null,
        /** The same assembled SQL that is given to tile-server (sql of GET /layers/:uid/datasource). The saved sql is used if absent */
        tile_sql?: string
    }
) & {
    /**
     * Types of the columns carried in tiles (GET /layers/:uid/columns). Used to make values compared in CartoCSS selectors match the column type.
     * Types are unknown if absent (only to-string labels are guessed)
     */
    columns?: Readonly<Record<string, LayerColumnKind>>
    /** The proj4 string of srid (GET /layers/:uid/datasource?srid=; the .mml srs). The epsg form is used if absent */
    proj4?: string
}

/** A layer placed on a map (list order is top = front; same shape as the web UI's OpenMapItem) */
export interface ArrangeItem {
    uid: string
    visible: boolean
    /** 0 to 1 */
    opacity: number
    /**
     * Map-specific style (style of a maps item). The export uses it instead of the layer's style if it passes validation (ValidateLayers);
     * if not, it exports with the layer's style and reports map_style_invalid (same as on screen)
     */
    style?: LayerStyle
}

/** What to export: a single layer or a whole map */
export type ExportTarget =
    | { kind: "layer", layer: ExportLayer }
    | {
        kind: "map"
        uid: string
        name: string
        /** The layers on the map (top is front) */
        items: readonly ArrangeItem[]
        /** Visible layers (the list may have items not here; ones in the list but not here are "invisible layers") */
        layers: readonly ExportLayer[]
        view: MapViewState | null
    }

/** When a basemap is included (not included in CartoCSS: BuildCartoCss ignores it) */
export interface ExportBasemap {
    definition: BasemapDefinition
    /** JSON of a style-type basemap (fetched from definition.url; null if unreadable, in which case only the background is used, with a warning) */
    style: StyleSpecification | null
    /** Background color (the background layer for a raster basemap or when the style could not be read; the theme background color, as on screen) */
    background: string
}

/**
 * What reads the exported style. web: MapLibre GL JS (pmtiles:// and cog:// need a protocol registered).
 * native: MapLibre Native (Flutter and React Native MapLibre; reads pmtiles:// but not cog://).
 * mapbox: Mapbox GL JS and Mapbox SDKs (neither can be read)
 */
export type ExportPlatform = "web" | "native" | "mapbox"

export interface ExportOptions {
    /** Origin used to make relative URLs (/tiles/..., /fonts/...) absolute (the web UI uses location.origin) */
    origin: string
    /** kazamap's glyphs (glyphs of GET /system/map; the basemap's glyphs if absent) */
    glyphs: string | null
    /** Served fonts and the default font (ServedFonts, DefaultFontFor; text-font is aligned to the served ones) */
    fonts: { served: readonly string[], fallback: string | null }
    /** The basemap to include (null or omitted: not included) */
    basemap?: ExportBasemap | null
    platform: ExportPlatform
    /**
     * Whether to also export the zoomed-out overview levels (the user chooses; the default on screen is to export them). Affects only layers with levels (ExportLayer.overview).
     * Reports overview_included if exported, overview_left_out if not (both info). Omitted means not exported
     */
    overview?: boolean
    /** What goes in the style's metadata (clues for importing again) */
    meta: { version: string | null, exported_at: string }
}

/**
 * A warning or notice from export (like StyleIssue: where and why. The screen builds the sentence from code and params; message is an English explanation).
 * level: warning means dropped, replaced or not readable as is; info means kept but worth knowing (kept items are always reported)
 */
export interface ExportIssue {
    level: "warning" | "info"
    code: ExportIssueCode
    message: string
    /** uid of the kazamap layer (none for basemap items) */
    layer_uid?: string
    /** Position of the sublayer within the kazamap layer (order of the saved style) */
    sublayer?: number
    /** Ids of the source and layer in the exported style */
    source_id?: string
    layer_id?: string
    /** Key within the layer (the spec's name, e.g. ["layout", "text-font"]) */
    path?: (string | number)[]
    /** What the screen fills into its sentence */
    params?: Record<string, string | number>
}

/**
 * - layer_missing: a layer on the map is not visible (deleted, or someone else's). Left out
 * - layer_undrawable: the source table is gone, untracked or not visible. Left out for a map; exported as is for a single layer
 * - layer_invalid: the style cannot be converted (e.g. the spec changed after saving). Left out
 * - map_style_invalid: the map-specific style no longer fits (e.g. a font that is not served). Exported with the layer's style
 * - basemap_unavailable: the JSON of a style basemap is missing. Only the background is used
 * - font_replaced: a font that is not served was replaced with the default font
 * - font_defaulted: text-font was not written, so the default font was used (info)
 * - font_expression: an expression names a font that is not served (left as is)
 * - unreachable_url: a URL not reachable from outside (localhost, private IPs and so on)
 * - protocol_kept: pmtiles:// / cog:// was kept (the reader needs preparation)
 * - protocol_dropped: a source with a protocol the reader cannot read was dropped together with the layers that use it
 * - spec: the exported style does not pass the spec's validation (validateStyleMin)
 * - mapbox_dropped: something Mapbox lacks (layer type, property, expression operator, style top level, source setting) was dropped (mapbox.ts)
 * - mapbox_approximated: replaced with something close in Mapbox (the look may change)
 * - mapbox_converted: rewritten in Mapbox's form (info; same meaning)
 * - cartocss_dropped: something CartoCSS cannot write (layer type, property, part of a filter) was dropped (cartocss.ts)
 * - cartocss_approximated: replaced with something close in CartoCSS (the look may change; e.g. a data-expression color split into bands)
 * - cartocss_converted: rewritten in CartoCSS form (info; e.g. a zoom expression turned into integer zoom bands, radius -> diameter)
 * - overview_included: the zoomed-out overview levels (heatmap) were exported (info; the level tiles are from kazamap's tile-server, and removing the levels leaves zoomed-out views empty)
 * - overview_left_out: a layer with levels was exported without them (info; zoomed-out views use the real tiles and are heavy)
 * - cartocss_note: something needed before using the .mml (info; params.kind: connection settings, search_path, fonts, Mapnik version, SELECT * because columns are unknown,
 *   +init=epsg: because proj4 is unknown (srs_init). Warnings: no data source, no srid, a SQL filter removed (filter_removed),
 *   a value shaped like !bbox! (mapnik_token), "]]>" (cdata_end), the SQL as tile-server runs it is unknown (raw_sql))
 */
export type ExportIssueCode =
    | "layer_missing"
    | "layer_undrawable"
    | "layer_invalid"
    | "map_style_invalid"
    | "basemap_unavailable"
    | "font_replaced"
    | "font_defaulted"
    | "font_expression"
    | "unreachable_url"
    | "protocol_kept"
    | "protocol_dropped"
    | "spec"
    | "mapbox_dropped"
    | "mapbox_approximated"
    | "mapbox_converted"
    | "cartocss_dropped"
    | "cartocss_approximated"
    | "cartocss_converted"
    | "cartocss_note"
    | "overview_included"
    | "overview_left_out"

export interface ExportResult<T> {
    output: T
    issues: ExportIssue[]
}
