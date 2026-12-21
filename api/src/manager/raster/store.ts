import _ from "ansuko"
import { First, Rows, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { RasterBand, RasterRecord } from "kazamap-shared/types/raster"
import type { RasterResampling } from "kazamap-shared/ingest/raster"

// Registry of imported rasters (kazamap_meta.rasters: an immutable log plus the rasters_live view).
// Renames and deletes also append a new version row, as imports do. File storage is in storage.ts.

/** One rasters_live row (raw DB shape). */
export interface RasterRow {
    uid: string
    name: string
    import_uid: string | null
    source_name: string | null
    source_srid: number | null
    /** Extent: one or two EPSG:4326 boxes as [west, south, east, north], so 4 or 8 numbers (older rows have 4). */
    bounds: number[]
    width: number
    height: number
    bands: RasterBand[]
    alpha: boolean
    resampling: RasterResampling
    min_zoom: number
    max_zoom: number
    file_generation: string
    file_size: string
    created_user_uid: string | null
    created_at: Date
    updated_at: Date
    /** Attribution from an open data scenario ({ source }); null otherwise. */
    properties: Record<string, unknown> | null
}

const LIVE_COLUMNS = `
    uid, name, import_uid, source_name, source_srid, bounds, width, height, bands, alpha, resampling, min_zoom, max_zoom,
    file_generation, file_size, created_user_uid, created_at, updated_at, properties`

/** Values inserted on import. */
export type NewRaster = Omit<RasterRow, "file_size" | "created_at" | "updated_at" | "properties"> & { file_size: number }

/**
 * Inserts the first version of a raster. properties: attribution from an open data scenario ({ source }),
 * the same shape as properties.source in tables_info for tables.
 */
export const InsertRaster = async (r: NewRaster & { properties?: Record<string, unknown> | null }, client?: pgClient): Promise<void> => {
    await First(`
        INSERT INTO $T{rasters} (
            uid, created_user_uid, updated_user_uid, name, import_uid, source_name, source_srid, bounds, width, height, bands,
            alpha, resampling, min_zoom, max_zoom, file_generation, file_size, properties
        ) VALUES ($1, $2, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`, [
        r.uid, r.created_user_uid, r.name, r.import_uid, r.source_name, r.source_srid, r.bounds, r.width, r.height,
        JSON.stringify(r.bands), r.alpha, r.resampling, r.min_zoom, r.max_zoom, r.file_generation, r.file_size,
        r.properties ? JSON.stringify(r.properties) : null,
    ], client)
}

/** The live row of a raster (undefined if missing or deleted). */
export const GetRasterRow = (uid: string, client?: pgClient) =>
    First<RasterRow>(`SELECT ${LIVE_COLUMNS} FROM $T{rasters_live} WHERE uid = $1`, [uid], client)

/** All rasters, newest first. Every user can see all of them. */
export const ListRasterRows = async (client?: pgClient) =>
    await Rows<RasterRow>(`SELECT ${LIVE_COLUMNS} FROM $T{rasters_live} ORDER BY created_at DESC, uid`, [], client) ?? []

/** For cleanup: live raster uid -> current file generation. */
export const LiveRasterGenerations = async (client?: pgClient): Promise<Map<string, string>> => {
    const rows = await Rows<{ uid: string, file_generation: string }>(`SELECT uid, file_generation FROM $T{rasters_live}`, [], client) ?? []
    return new Map(rows.map(r => [r.uid, r.file_generation]))
}

/**
 * Copies the latest version into a new one (rename or delete). Returns null if there is no latest version or it is deleted.
 * $3 = new name (null keeps it), $4 = delete.
 */
const appendVersion = (uid: string, userUid: string | null, name: string | null, deleted: boolean, client?: pgClient) =>
    First<{ uid: string }>(`
        WITH latest AS (
            SELECT * FROM $T{rasters} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1
        )
        INSERT INTO $T{rasters} (
            uid, created_user_uid, updated_user_uid, deleted_at, properties, name, import_uid, source_name, source_srid, bounds,
            width, height, bands, alpha, resampling, min_zoom, max_zoom, file_generation, file_size
        )
        SELECT
            l.uid, l.created_user_uid, $2, CASE WHEN $4::boolean THEN clock_timestamp() END, l.properties, COALESCE($3, l.name),
            l.import_uid, l.source_name, l.source_srid, l.bounds, l.width, l.height, l.bands, l.alpha, l.resampling,
            l.min_zoom, l.max_zoom, l.file_generation, l.file_size
        FROM latest l
        WHERE l.deleted_at IS NULL
        RETURNING uid`, [uid, userUid, name, deleted], client)

/** Renames by appending a version. false if missing or deleted. */
export const RenameRaster = async (uid: string, name: string, userUid: string | null) =>
    !!await appendVersion(uid, userUid, name, false)

/** Deletes by appending a deleted version (the file is removed later by CleanupRasters). false if missing or already deleted. */
export const DeleteRaster = async (uid: string, userUid: string | null) =>
    !!await appendVersion(uid, userUid, null, true)

/** COG URL (under cog_endpoint in app.yaml; /cogs by default). */
export const CogUrl = (uid: string, generation: string) => {
    const endpoint = ((GetConfig<AppConfig>("app") || {}).cog_endpoint || "/cogs").replace(/\/$/, "")
    return `${endpoint}/${uid}/${generation}.tif`
}

/** Converts a row to the API response shape. */
export const ToRasterRecord = (row: RasterRow, canEdit: boolean): RasterRecord => ({
    uid: row.uid,
    name: row.name,
    source_name: row.source_name,
    source_srid: row.source_srid,
    bounds: _.chunk(row.bounds.map(Number), 4) as RasterRecord["bounds"],
    width: row.width,
    height: row.height,
    bands: row.bands,
    alpha: row.alpha,
    resampling: row.resampling,
    file_size: _.toNumber(row.file_size) ?? 0,
    min_zoom: row.min_zoom,
    max_zoom: row.max_zoom,
    cog_url: CogUrl(row.uid, row.file_generation),
    import_uid: row.import_uid,
    created_user_uid: row.created_user_uid,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    can_edit: canEdit,
    properties: row.properties ?? null,
})
