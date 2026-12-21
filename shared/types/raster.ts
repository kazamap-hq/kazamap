// API types of imported rasters (kazamap_meta.rasters).
//
// Rasters are not stored in the user's DB. kazamap converts them to a COG in EPSG:3857 (GoogleMapsCompatible) and stores that,
// and tile-server serves it with Range requests like PMTiles (a hard-to-guess URL, no authentication).
// MapLibre reads it directly through maplibre-cog-protocol (cog://).
// Every kazamap user can see a raster; only its creator and admins can rename or delete it (finer-grained sharing is not supported).
// Shared by the API and the web UI, so this file must not depend on Node APIs.

import * as z from "zod"
import type { LonLatBoxes } from "../helpers/lonlat_box"
import { RASTER_NAME_MAX, type ImportRasterResampling } from "./import"

/** One band (values from gdalinfo of the converted COG; min and max are approximate) */
export interface RasterBand {
    /** GDAL type (Byte / UInt16 / Int16 / Float32 ...) */
    type: string
    nodata: number | null
    min: number | null
    max: number | null
    /** Red / Green / Blue / Alpha / Gray / Palette / Undefined ... */
    color_interp: string | null
}

/** One item of GET /rasters and GET /rasters/:uid */
export interface RasterRecord {
    uid: string
    name: string
    /** Original file name */
    source_name: string | null
    /** Original coordinate system (EPSG code; null if there is a CRS that does not match an EPSG code) */
    source_srid: number | null
    /** Extent (one or two EPSG:4326 boxes; two when it crosses the antimeridian) */
    bounds: LonLatBoxes
    /** Pixel size of the converted COG */
    width: number
    height: number
    /** Does not include the alpha band (kept separately in alpha) */
    bands: RasterBand[]
    /** Whether alpha was added in the conversion (makes areas outside the extent and nodata transparent) */
    alpha: boolean
    /** Resampling used in the conversion (auto is replaced by the value chosen) */
    resampling: Exclude<ImportRasterResampling, "auto">
    /** Size of the COG in bytes */
    file_size: number
    /** Zoom range decided from the COG overviews (GoogleMapsCompatible levels) */
    min_zoom: number
    max_zoom: number
    /** COG URL (under cog_endpoint in app.yaml; pass it to maplibre-cog-protocol with `cog://` in front) */
    cog_url: string
    /** uid of the import that loaded it */
    import_uid: string | null
    created_user_uid: string | null
    created_at: string
    updated_at: string
    /** Whether the user can rename or delete it (the creator and admins) */
    can_edit: boolean
    /** Attribution of rasters imported by an open data scenario ({ source }, the same shape as properties.source of tables; shown in the map's data attribution) */
    properties: Record<string, unknown> | null
}

const rasterUpdate = z.object({
    name: z.string().trim().min(1).max(RASTER_NAME_MAX),
})
export type RasterUpdate = z.infer<typeof rasterUpdate>

/** Body of PUT /rasters/:uid */
export const ParseRasterUpdate = (value: unknown): RasterUpdate | null => {
    const res = rasterUpdate.safeParse(value)
    return res.success ? res.data : null
}

export type RasterErrorReason = "invalid_request" | "forbidden"
