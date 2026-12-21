import path from "node:path"
import { closeSync, openSync, promises as fsp, write as fsWrite, writeSync } from "node:fs"
import { promisify } from "node:util"
import { Compression, S2PMTilesWriter, TileType, type Writer } from "s2-pmtiles"
import { MetadataBuilder } from "s2-tilejson"
import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { First, Query, GetClient, Rows } from "kazamap-shared/helpers/db"
import { AssertServableRole, LayerError, PgErrorCode, toLayerError } from "./layer_sql"
import { DataBbox, FeatureFieldTypes, GenerateTileBuffer, LABEL_LAYER_SUFFIX, ResolveRenderContext, TilesWithData } from "./tile"
import { CountTiles, EnumerateTiles } from "./tile_enum"
import { BoxesSpan, type LonLatBoxes } from "kazamap-shared/helpers/lonlat_box"
import { EnqueuePmtilesExport, PmtilesExportJobData } from "./queue"
import { HoldLiveCacheTable, ReleaseHeldTable, StartHeartbeat } from "./held_table"
import { AssertDestinationOpenToKeyless, Destination, DestinationKey, DestinationSegment, DestinationUrl, OpenDestinationWriter, ResolveDestination } from "./destination"
import { LayerMeta, LayerMetaLocalTtlSeconds } from "./layer_meta"
import { DrainTiles, LayerRasterSubject, MapRasterSubject, SeedConcurrency, SeedStatementTimeoutMs } from "./seed"
import { AssertMapAccess, AssertMapServable, ExportRasterTile, ParseRasterVariant, RasterEnabled, RasterVariant, RasterVariantSuffix } from "./raster"
import { AssertTileAccess, TileAccess, TileGrant } from "./tile_token"
import type { LayerVisibility } from "kazamap-shared/types"
import { GetMapStyle, GetMapStyleByUid } from "./map_style"
import { SafeAttribution } from "kazamap-shared/helpers/attribution"
import { TenantUrlPrefix } from "./servers"
import { TenantPathSegments } from "./tenant_scope"

// PMTiles export: bakes cache tables (MVT) or rendered images (raster) into one .pmtiles file, and serves finished files. Does not build the cache itself.
/**
 * `POST /layers/:id/export/pmtiles`.
 * Bakes the contents of the cache table into one `.pmtiles` file for the zoom range. Uploading to S3 is not part of this;
 * tile-server serves the file itself with `GET /pmtiles/:layer_id/:generation.pmtiles` (see service/pmtiles.ts; Express `res.sendFile` supports Range requests).
 * With a destination (the name of an output destination, see destination.ts):
 * - s3, dir: put at `{prefix}/{layer_id}/{generation}-{param_hash}.pmtiles` (written to PMTILES_DIR first, then copied; the local file is deleted). Not served by GET /pmtiles.
 * - download: kept in PMTILES_DIR and not served by GET /pmtiles. The requester fetches it with `GET /layers/:id/jobs/:job_uid/file` (Bearer; the api checks permission and relays).
 * The automatic re-export (ScheduleAutoPmtilesExport) goes through the same runPmtilesExport; only the placement differs (autoExportPlacement).
 * The limit on queries that read user data is TILE_SEED_STATEMENT_TIMEOUT_MS, the same as seed (no limit by default; statement_timeout_sec in db.yaml is also dropped).
 */
export interface CreatePmtilesExportInput {
    min_zoom?: number
    max_zoom?: number
    destination?: unknown
    mode?: "sync" | "async"
    /** Raster form (same `format`, `ratio` and `colors` as seed). MVT when format is omitted or pbf (a map defaults to png). */
    format?: unknown
    ratio?: unknown
    colors?: unknown
}

export type PmtilesExportResult =
    | { mode: "sync"; row: AnyObject }
    | { mode: "async"; layer_id?: string; map_uid?: string; job_uid: string; status: "building"; job_status_url: string }

/** Owner of an export row (a layer or a map; maps are raster only; same as tile_seeds) */
interface PmtilesOwner {
    layerId: string | null
    mapUid: string | null
}

const ownerLabel = (o: PmtilesOwner): string => o.mapUid ? `map "${o.mapUid}"` : `layer "${o.layerId}"`
/** Owner level under PMTILES_DIR (after the tenant level). A layer is `{layer_id}`, a map is `_maps/{map_uid}`. */
const ownerSegments = (o: PmtilesOwner): string[] => o.mapUid ? ["_maps", sanitizeSegment(o.mapUid)] : [sanitizeSegment(o.layerId ?? "")]

/** Interval at which liveness is written (number of tiles) */
const PROGRESS_EVERY = 200

const pmtilesDir = (): string => process.env.PMTILES_DIR || path.join(process.cwd(), "pmtiles")
const jobStatusUrl = (layerId: string, jobUid: string): string => `${TenantUrlPrefix()}/layers/${layerId}/jobs/${jobUid}`
const sanitizeSegment = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_")

/**
 * SECURITY (file access): returns the real path (realpath) of a row's file_path only if it points inside that layer's level of the current tenant's storage
 * (PMTILES_DIR, or `PMTILES_DIR/@<tenant>/` for a tenant). Otherwise null (not served, not deleted).
 * Rows live in the tenant's DB, and for a tenant with `auth: none` and no render user even keyless SQL can rewrite them (a tenant DB is less trusted than the process).
 * Without this check, `servers.yaml` (the DB passwords of all tenants) or another tenant's export could be served, or arbitrary files deleted.
 * The default tenant's layer level does not start with `@`, so it never falls into a tenant's storage. A missing file is also null (ENOENT; the caller returns 404).
 */
const ownedPmtilesPath = async (filePath: string | null | undefined, owner: PmtilesOwner): Promise<string | null> => {
    if (!filePath) { return null }
    let real: string
    let base: string
    try {
        real = await fsp.realpath(filePath)
        base = await fsp.realpath(pmtilesDir())
    } catch {
        return null
    }
    const segments = path.relative(base, real).split(path.sep)
    // Levels are `[@<tenant>,] <layer>, <file>` (a map is `_maps, <map uid>`). The layer level is checked too (in strict mode, so another layer with a different role is not served).
    const expected = [...TenantPathSegments(), ...ownerSegments(owner)]
    const inside = segments.length === expected.length + 1 && expected.every((seg, i) => segments[i] === seg)
    if (inside) { return real }
    // The path value is not logged (it is a string put there by whoever rewrote the DB).
    console.warn("[SECURITY]", _.jsonStringify({
        position: "PMTILES", reason: "file_path_outside_pmtiles_dir", layer_id: owner.layerId, map_uid: owner.mapUid ?? undefined,
        message: "pmtiles_exports.file_path points outside this tenant's PMTILES_DIR; not served or deleted (was the tile-server table edited?)",
    }))
    return null
}

// --- lng/lat bounds from tile coordinates (for PMTiles metadata; enumeration is in tile_enum.ts) ---
const tileYToLat = (y: number, n: number): number => {
    const yFrac = y / n
    return (Math.atan(Math.sinh(Math.PI * (1 - 2 * yFrac))) * 180) / Math.PI
}

const tileToLngLatBounds = (z: number, x: number, y: number): [number, number, number, number] => {
    const n = 2 ** z
    const west = (x / n) * 360 - 180
    const east = ((x + 1) / n) * 360 - 180
    const north = tileYToLat(y, n)
    const south = tileYToLat(y + 1, n)
    return [west, south, east, north]
}

/**
 * Placement of automatic exports (a fixed name points at the latest, and the previous generation is deleted).
 * - Default (PMTILES_DIR): files are per generation (`{generation}-auto-{id}.pmtiles`, so the previous one can be served while writing), and
 *   `GET /pmtiles/:layer_id/latest.pmtiles` serves the last finished one. When one finishes, the previous automatic rows and files are deleted (pruneAutoExports).
 * - s3, dir: overwrite `{prefix}/{layer_id}/latest.pmtiles` (s3 when done, dir swapped by rename; if it fails midway the previous one stays).
 */
const AUTO_LATEST_FILE = "latest.pmtiles"

const writeAt = promisify(fsWrite)

/**
 * Where to write. Manual exports to the default location are named only by generation and version, so the same name is written many times:
 * write to a temporary name and swap by rename when done (commitWritten). Two concurrent writers do not write the same file, and a file being served is never half written
 * (readers keep the previous file). Other names (automatic, with a destination) differ every time, so they are written as is.
 */
const writePathOf = (filePath: string, exportId: string, replaceable: boolean): string => replaceable ? `${filePath}.${exportId}.tmp` : filePath
/** Moves the finished file to its place (renames only those written to a temporary name; within one file system, so the swap is instant) */
const commitWritten = async (writePath: string, filePath: string): Promise<void> => {
    if (writePath !== filePath) { await fsp.rename(writePath, filePath) }
}

/** First 7 bytes of PMTiles v3 (the magic of the spec; the 8th byte is the version) */
const PMTILES_MAGIC = Buffer.from("PMTiles", "ascii")
/** Position of the bounds and center in the PMTiles v3 header (25 bytes from the 102nd byte; the header is 127 bytes) */
export const PMTILES_BOUNDS_OFFSET = 102
const PMTILES_BOUNDS_LENGTH = 25

/**
 * The 25 bytes of the PMTiles v3 header holding the bounds (minLon, minLat, maxLon, maxLat) and center (zoom, lon, lat) (used by ClosableFileWriter.writeBounds and
 * the basemap writer basemap_pmtiles.ts). Degrees are signed 32-bit integers times 1e7 (little endian).
 * For a range crossing the antimeridian (two boxes), bounds are -180 to 180 (MapLibre cannot express west > east in bounds, and would stop fetching tiles on one side).
 * The center and its zoom come from the narrower arc (BoxesSpan; the center of a crossing range is on the Pacific side).
 */
export const PmtilesBoundsBytes = (bbox: LonLatBoxes, minZoom: number, maxZoom: number): Buffer => {
    const lon = (v: number): number => Math.max(-180, Math.min(180, _.toNumber(v) || 0))
    const lat = (v: number): number => Math.max(-90, Math.min(90, _.toNumber(v) || 0))
    const [west, east] = bbox.length === 1 ? [lon(bbox[0][0]), lon(bbox[0][2])] : [-180, 180]
    const [south, north] = [lat(Math.min(...bbox.map(b => b[1]))), lat(Math.max(...bbox.map(b => b[3])))]
    const spanOf = BoxesSpan(bbox)
    // The center zoom is where the extent fits in about one tile (among the zooms where tiles were actually written)
    const span = Math.max(spanOf?.width ?? east - west, north - south)
    const fit = span > 0 ? Math.floor(Math.log2(360 / span)) : maxZoom
    const [centerLon, centerLat] = spanOf?.center ?? [(west + east) / 2, (south + north) / 2]
    const e7 = (v: number): number => Math.round(v * 1e7)
    const buf = Buffer.alloc(PMTILES_BOUNDS_LENGTH)
    buf.writeInt32LE(e7(west), 0)
    buf.writeInt32LE(e7(south), 4)
    buf.writeInt32LE(e7(east), 8)
    buf.writeInt32LE(e7(north), 12)
    buf.writeUInt8(Math.max(minZoom, Math.min(maxZoom, fit)), 16)
    buf.writeInt32LE(e7(lon(centerLon)), 17)
    buf.writeInt32LE(e7(lat(centerLat)), 21)
    return buf
}

/**
 * Writer for the PMTiles file (a Writer for s2-pmtiles). The FileWriter of s2-pmtiles cannot close the fd it opened, so every export leaked an fd,
 * and even after copying to an external destination and unlinking, disk space was not freed until tile-server restarted. This closes on close.
 * append writes after the current position; write (header, directory) writes at a given position (opened with "w+" so positioned writes work; "a+" always appends to the end).
 */
class ClosableFileWriter implements Writer {
    readonly #fd: number
    #closed = false
    constructor(file: string) { this.#fd = openSync(file, "w+") }
    async write(data: Uint8Array, offset: number): Promise<void> { await writeAt(this.#fd, data, 0, data.byteLength, offset) }
    async append(data: Uint8Array): Promise<void> { await writeAt(this.#fd, data, 0, data.byteLength, null) }
    appendSync(data: Uint8Array): void { writeSync(this.#fd, data, 0, data.byteLength, null) }
    /**
     * Sets the first 7 bytes to the magic of the spec ("PMTiles"). The s2-pmtiles Writer writes only the first 2 bytes ("PM"), leaving bytes 3-7 as 0.
     * A reader that checks only 2 bytes can read it, but a reader that checks 7 bytes does not accept it as PMTiles. Call after the header is written (commit).
     */
    async writeMagic(): Promise<void> { await this.write(PMTILES_MAGIC, 0) }
    /**
     * Writes the header bounds (bytes 102-117: minLon, minLat, maxLon, maxLat) and center (118: zoom; 119-126: lon, lat). The s2-pmtiles Writer writes only up to
     * the zoom (100, 101), so these stay 0. The pmtiles reader passes them as TileJSON bounds, so MapLibre would not fetch tiles outside
     * [0,0,0,0] and would draw nothing. Degrees are signed 32-bit integers times 1e7 (little endian). Call after the header is written (commit).
     * For a range crossing the antimeridian (two boxes), bounds are -180 to 180 (MapLibre cannot express west > east in bounds, and would stop fetching tiles on one side).
     * The center and its zoom come from the narrower arc (BoxesSpan; the center of a crossing range is on the Pacific side).
     */
    async writeBounds(bbox: LonLatBoxes, minZoom: number, maxZoom: number): Promise<void> {
        await this.write(PmtilesBoundsBytes(bbox, minZoom, maxZoom), PMTILES_BOUNDS_OFFSET)
    }
    close(): void {
        if (this.#closed) { return }
        this.#closed = true
        closeSync(this.#fd)
    }
}
// For tenant jobs, prefix `/v1/<tenant>` (tile_url is written to the row, so it uses the tenant at write time)
const autoLatestUrl = (layerId: string): string => `${TenantUrlPrefix()}/pmtiles/${layerId}/${AUTO_LATEST_FILE}`

const fetchExportRow = (id: string): Promise<AnyObject | null> =>
    First<AnyObject>(
        `SELECT layer_id, map_uid, job_uid, status, min_zoom, max_zoom, raster, destination, location, tile_url, tile_count, built_at, error_message
         FROM $T{pmtiles_exports} WHERE id = $1`, id,
    )

/** Destinations usable for automatic exports (default, s3, dir). download is for the requester to fetch and nobody does for automatic ones, so it is rejected. */
const checkAutoDestination = (destination: Destination | null): void => {
    if (destination?.type === "download") {
        throw new LayerError("destination_not_applicable", 422, `destination "${destination.name}" (type download) cannot be used for auto export`)
    }
}

/**
 * When an automatic export finishes, deletes that layer's previous automatic rows (finished or stopped) and files in the default location.
 * Rows still held (held_table) stay until GC releases them. s3 and dir overwrote latest.pmtiles, so there is nothing to delete
 * (the latest.pmtiles of a previous destination is not deleted when the destination changes). Failures are only logged (the export itself is done).
 */
const pruneAutoExports = async (layerId: string, exportId: string, raster: boolean): Promise<void> => {
    try {
        // MVT and raster each keep their own latest, so only the previous ones of the same kind are deleted
        const rows = await Rows<{ file_path: string | null }>(
            `DELETE FROM $T{pmtiles_exports}
             WHERE layer_id = $1 AND auto AND id < $2 AND status <> 'building' AND held_table IS NULL AND (raster IS NOT NULL) = $3
             RETURNING file_path`,
            [layerId, exportId, raster],
        ) ?? []
        for (const r of rows) {
            const owned = await ownedPmtilesPath(r.file_path, { layerId, mapUid: null })
            if (owned) { await _.swallow(() => fsp.unlink(owned)) }
        }
    } catch (e) {
        console.warn("[PMTILES]", "failed to prune previous auto exports", layerId, (e as Error)?.message)
    }
}

/**
 * Body of the export (get bbox -> enumerate tile coordinates -> generate one tile at a time -> write PMTiles -> update the row).
 * The sync path awaits it in place and the async path calls the same function from the BullMQ Worker (`ProcessPmtilesExportJob`),
 * which avoids a duplicate implementation (same idea as finalizeLayerBuild in `manager/layer.ts`).
 */
const runPmtilesExport = async (
    exportId: string, layerId: string, geomColumn: string, requestedGeneration: number, minZoom: number, maxZoom: number, destinationName: string | null = null,
): Promise<void> => {
    // Local file to delete when done. Set from the moment it is created; removed from this only on success for files that stay locally (default, download)
    // (a file left by a failed run used to remain; files with a destination have a different name every time, so the next cleanup would not catch them).
    let cleanup: string | null = null
    let fileWriter: ClosableFileWriter | null = null
    const timeout = { statementTimeoutMs: SeedStatementTimeoutMs() }
    // Liveness marker (so GC does not treat the hold of a running export as stopped)
    const heartbeat = StartHeartbeat("pmtiles_exports", exportId)
    // SECURITY (state transitions): the finished record is written only to this process's own row that is still exporting. A row turned into error while writing
    // (strict-mode startup, periodic forgetPmtilesExports, GC dropLostHolds) must not be set back to active: writing by id alone could make a row whose hold remained
    // and was not deleted serve its previous contents through GET /pmtiles. If it cannot be written, the local file is deleted (cleanup is cleared after this).
    const activate = async (set: string, values: unknown[]): Promise<void> => {
        const n = values.length
        const done = await Query<{ id: string }>({
            text: `UPDATE $T{pmtiles_exports} SET status = 'active', ${set}, built_at = clock_timestamp()
                   WHERE id = $${n + 1} AND layer_id = $${n + 2} AND status = 'building' RETURNING id`,
            values: [...values, exportId, layerId],
        })
        if (_.isEmpty(done)) { throw new LayerError("export_superseded", 409, `the export of layer "${layerId}" was stopped while it was being written`) }
    }
    try {
        // The row must be an exporting row of the same layer (so after a DB switch, a job of the previous DB does not rewrite a different row with the same id in the new DB)
        const self = await First<{ auto: boolean }>(
            `SELECT auto FROM $T{pmtiles_exports} WHERE id = $1 AND layer_id = $2 AND status = 'building'`, [exportId, layerId])
        // The layer was deleted (PurgeLayerObjects removed the row)
        if (!self) { throw new LayerError("not_found", 404, `layer "${layerId}" not found`) }
        const auto = self.auto === true
        // An automatic export defers to a newer automatic row if there is one, and writes nothing (true means it deferred). Checked 3 times:
        // - At start: it was rebuilt while waiting. The same generation is not written twice.
        // - Just before copying out, and just before the finished record: an older generation that ran concurrently (PMTILES_EXPORT_CONCURRENCY of 2 or more, or several tile-servers)
        //   must not overwrite latest.pmtiles later, and must not leave rows and files of the previous generation in the default location. A short gap between the check and the write remains.
        const superseded = async (): Promise<boolean> => {
            if (!auto || !await First(`SELECT 1 AS found FROM $T{pmtiles_exports} WHERE layer_id = $1 AND auto AND raster IS NULL AND id > $2 LIMIT 1`, [layerId, exportId])) { return false }
            await Query({
                text: `UPDATE $T{pmtiles_exports} SET status = 'error', error_message = $1, updated_at = clock_timestamp()
                       WHERE id = $2 AND layer_id = $3 AND status = 'building'`,
                values: ["superseded by a newer auto export of this layer", exportId, layerId],
            })
            return true
        }
        if (await superseded()) { return }
        // The destination registry can change after the request (after a restart), so it is looked up again before writing
        const destination = ResolveDestination(destinationName, "pmtiles")
        if (auto) { checkAutoDestination(destination) }
        // Read from the same place and role as tile delivery (the cache table for a cache layer, with the pg_role if there is one).
        // Hold the current generation's table so that a rebuild during the export does not delete the previous generation (held_table.ts).
        // If it was rebuilt while queued (async), export with the generation at start (fix the row's generation).
        const ctx = await HoldLiveCacheTable("pmtiles_exports", exportId, layerId, {}, await ResolveRenderContext(layerId, {}), "export_stale")
        if (ctx.source.strategy !== "cache") {
            throw new LayerError("export_not_applicable", 409, `pmtiles export requires cache_mode="cache" (layer is "${ctx.source.strategy}")`)
        }
        const source = ctx.source
        const generation = ctx.generation
        if (generation !== requestedGeneration) {
            await Query({ text: `UPDATE $T{pmtiles_exports} SET generation = $1 WHERE id = $2`, values: [generation, exportId] })
        }
        const bboxRow = await DataBbox(source, geomColumn, timeout)
        if (!bboxRow) { throw new LayerError("export_empty", 422, `layer "${layerId}" has no rows to export`) }

        // The limit is checked by the number of grid cells in the bbox (before skipping areas without rows, so it can reject before starting)
        const gridCount = CountTiles(bboxRow, minZoom, maxZoom)
        const tilesLimit = _.toNumber(process.env.PMTILES_MAX_TILES) || 200_000
        if (gridCount > tilesLimit) {
            throw new LayerError("export_too_large", 422, `export would produce ${gridCount} tiles (limit ${tilesLimit}); narrow the zoom range`)
        }

        // A tenant (servers.yaml) goes under the `@<tenant>/` level (otherwise exports of different tenants with the same layer_id and generation wrote the same file).
        // Serving reads the row's file_path, so adding a level does not change GET /pmtiles.
        const dir = path.join(pmtilesDir(), ...TenantPathSegments(), sanitizeSegment(layerId))
        await fsp.mkdir(dir, { recursive: true })
        // Files with a destination are kept apart from the name GET /pmtiles serves ({generation}.pmtiles)
        const filePath = path.join(dir, destination ? `${generation}-export-${exportId}.pmtiles` : auto ? `${generation}-auto-${exportId}.pmtiles` : `${generation}.pmtiles`)
        const writePath = writePathOf(filePath, exportId, !destination && !auto)
        await _.swallow(() => fsp.unlink(writePath)) // remove leftovers from a previous failed run (no-op if none)

        fileWriter = new ClosableFileWriter(writePath)
        cleanup = writePath
        // Tiles are passed as is (S2PMTilesWriter gzips by default; passing an already gzipped LocalFS tile would compress twice)
        const writer = new S2PMTilesWriter(fileWriter, TileType.Pbf)
        const metadataBuilder = new MetadataBuilder()
        metadataBuilder.setName(layerId)
        metadataBuilder.setExtension("pbf")
        metadataBuilder.setScheme("xyz")
        metadataBuilder.setType("vector")

        // writer.writeTileXYZ advances its internal write offset serially, so it is not parallelized
        let tileCount = 0
        let sinceProgress = 0
        let fields: Record<string, string> | null = null
        let writtenMinZoom = Infinity
        let writtenMaxZoom = -Infinity
        // A tile with no rows is skipped together with all its lower zooms (tile_enum.ts)
        const tiles = EnumerateTiles(bboxRow, minZoom, maxZoom, ts => TilesWithData(source, geomColumn, generation, ts, timeout))
        for await (const t of tiles) {
            // Write liveness (so GC does not treat a leftover hold as stopped; no count is kept, only the time)
            if (++sinceProgress >= PROGRESS_EVERY) {
                sinceProgress = 0
                await Query({ text: `UPDATE $T{pmtiles_exports} SET updated_at = clock_timestamp() WHERE id = $1`, values: [exportId] })
            }
            const buffer = await GenerateTileBuffer(source, geomColumn, generation, "", [], t.z, t.x, t.y, timeout)
            if (buffer.length === 0) { continue } // empty tiles are not written (PMTiles assumes a sparse grid)
            await writer.writeTileXYZ(t.z, t.x, t.y, buffer)
            metadataBuilder.addTileWM(t.z, t.x, t.y, tileToLngLatBounds(t.z, t.x, t.y))
            fields ??= FeatureFieldTypes(source, generation)
            writtenMinZoom = Math.min(writtenMinZoom, t.z)
            writtenMaxZoom = Math.max(writtenMaxZoom, t.z)
            tileCount++
        }
        // The row exists but this zoom range produced no tile (only low zooms were chosen and every shape collapsed below 1px).
        // With 0 tiles, the s2-pmtiles Writer writes the S2 form (262-byte header), which PMTiles readers cannot read. So nothing is written and it is an error.
        if (tileCount === 0) { throw new LayerError("export_empty", 422, `layer "${layerId}" has no tiles to export at zoom ${minZoom}-${maxZoom}`) }
        // Metadata: vector_layers (the MVT layer name is layer_id), minzoom and maxzoom. Without them GDAL cannot open it (Missing vector_layers[] metadata).
        // Zooms are those of the tiles actually written, same as the header. s2-tilejson's addLayer creates fields empty, so they are filled after commit.
        // The label points for polygons (`<layer_id>:label`) include only columns the point layer has.
        metadataBuilder.addLayer(layerId, { minzoom: writtenMinZoom, maxzoom: writtenMaxZoom, drawTypes: [], shape: {} })
        const labelLayer = source.labelColumns?.length ? `${layerId}${LABEL_LAYER_SUFFIX}` : null
        if (labelLayer) { metadataBuilder.addLayer(labelLayer, { minzoom: writtenMinZoom, maxzoom: writtenMaxZoom, drawTypes: [], shape: {} }) }
        const metadata = metadataBuilder.commit()
        metadata.vector_layers.forEach(l => { l.fields = l.id === labelLayer ? _.pick(fields ?? {}, source.labelColumns ?? []) : fields ?? {} })
        await writer.commit(metadata)
        await fileWriter.writeMagic()
        await fileWriter.writeBounds(bboxRow, writtenMinZoom, writtenMaxZoom)
        fileWriter.close()
        // Once written, the generation table is not read any more, so the previous generation is not kept alive during the (possibly long) copy out
        await ReleaseHeldTable("pmtiles_exports", exportId, layerId)

        if (destination && destination.type !== "download") {
            // The key includes the zoom range (writing z0-14 and then z0-10 for the same generation overwrote the same key, and the previous job's location pointed at different contents).
            // An automatic export overwrites latest.pmtiles.
            const key = DestinationKey(destination, DestinationSegment(layerId), auto ? AUTO_LATEST_FILE : `${generation}-${ctx.paramHash}-z${minZoom}-${maxZoom}.pmtiles`)
            if (await superseded()) { return }
            // A row turned into error while writing is not copied out (noticing in activate is too late: external destinations are not served by kazamap, so even if the row is error
            // the file can be fetched, and for an automatic export latest.pmtiles would be overwritten with the previous contents).
            // A short gap between the check and the write remains (same as superseded).
            if (!await First(`SELECT 1 AS found FROM $T{pmtiles_exports} WHERE id = $1 AND layer_id = $2 AND status = 'building'`, [exportId, layerId])) {
                throw new LayerError("export_superseded", 409, `the export of layer "${layerId}" was stopped while it was being written`)
            }
            await OpenDestinationWriter(destination).putFile(key, filePath, { contentType: "application/vnd.pmtiles" })
            await activate("location = $1, tile_url = $2, tile_count = $3", [key, DestinationUrl(destination, key), tileCount])
            if (auto) { await pruneAutoExports(layerId, exportId, false) }
            return
        }
        if (destination) {
            // download: kept locally and fetched with GET /layers/:id/jobs/:job_uid/file (no tile_url)
            await activate("file_path = $1, tile_count = $2", [filePath, tileCount])
            cleanup = null
            return
        }

        const tileUrl = auto ? autoLatestUrl(layerId) : `${TenantUrlPrefix()}/pmtiles/${layerId}/${generation}.pmtiles`
        // When deferred, the local file is deleted too (cleanup was not cleared)
        if (await superseded()) { return }
        await commitWritten(writePath, filePath)
        // After the swap, a failure of the finished record does not delete it (same generation and version contents; the previous row serves the same name)
        cleanup = filePath === writePath ? cleanup : null
        await activate("file_path = $1, tile_url = $2, tile_count = $3", [filePath, tileUrl, tileCount])
        cleanup = null
        if (auto) { await pruneAutoExports(layerId, exportId, false) }
    } catch (e) {
        const err = await toLayerError(e)
        await _.swallow(() => Query({
            text: `UPDATE $T{pmtiles_exports} SET status = 'error', error_message = $1 WHERE id = $2 AND layer_id = $3 AND status = 'building'`,
            values: [err.message, exportId, layerId],
        }))
        throw err
    } finally {
        heartbeat.stop()
        fileWriter?.close()
        if (cleanup) { await _.swallow(() => fsp.unlink(cleanup!)) }
        await ReleaseHeldTable("pmtiles_exports", exportId, layerId)
    }
}

/** Owner condition of a row ($n and $n+1 take ownerValues; a map's row has NULL layer_id) */
const ownerWhere = (n: number): string => `layer_id IS NOT DISTINCT FROM $${n} AND map_uid IS NOT DISTINCT FROM $${n + 1}`
const ownerValues = (o: PmtilesOwner): unknown[] => [o.layerId, o.mapUid]

/** Latest name of an automatic export (raster). When the form changes, the name changes. */
const autoLatestRasterFile = (v: RasterVariant): string => `latest${RasterVariantSuffix(v)}.${v.format}.pmtiles`

/**
 * Raster PMTiles: writes the images of a layer or a map for a zoom range into one file. What to draw, the extent and whether rows exist are the same as raster seed
 * (LayerRasterSubject, MapRasterSubject). An image already in LocalFS with the same form is reused; otherwise it is drawn and not stored (ExportRasterTile).
 * Workers draw, so layers with direct are accepted, and the generation table is not held (as with seed; if the subject changes midway, it stops with export_stale).
 * Placement is the same as MVT (default, s3, dir, download). The default name is the version (`{generation}-{param_hash}-{style hash}{@2x}{-c64}.{format}`;
 * a map is `m{cache_buster}-...`; the row's version), and an automatic export is `latest{@2x}{-c64}.{format}.pmtiles`.
 * Images are not recompressed (tiles and directory use Compression.None; PNG and WebP are already compressed).
 */
const runRasterPmtilesExport = async (exportId: string, owner: PmtilesOwner, destinationName: string | null): Promise<void> => {
    let cleanup: string | null = null
    let fileWriter: ClosableFileWriter | null = null
    const timeout = { statementTimeoutMs: SeedStatementTimeoutMs() }
    const heartbeat = StartHeartbeat("pmtiles_exports", exportId)
    const values = ownerValues(owner)
    const stillBuilding = async (): Promise<boolean> =>
        !!await First(`SELECT 1 AS found FROM $T{pmtiles_exports} WHERE id = $1 AND ${ownerWhere(2)} AND status = 'building'`, [exportId, ...values])
    const superseded = (): LayerError => new LayerError("export_superseded", 409, `the export of ${ownerLabel(owner)} was stopped while it was being written`)
    // The finished record is written only to this process's own row that is still exporting (same as activate in runPmtilesExport)
    const activate = async (set: string, setValues: unknown[]): Promise<void> => {
        const n = setValues.length
        const done = await Query<{ id: string }>({
            text: `UPDATE $T{pmtiles_exports} SET status = 'active', ${set}, built_at = clock_timestamp()
                   WHERE id = $${n + 1} AND ${ownerWhere(n + 2)} AND status = 'building' RETURNING id`,
            values: [...setValues, exportId, ...values],
        })
        if (_.isEmpty(done)) { throw superseded() }
    }
    try {
        const self = await First<{ auto: boolean; raster: RasterVariant | null; min_zoom: number; max_zoom: number }>(
            `SELECT auto, raster, min_zoom, max_zoom FROM $T{pmtiles_exports} WHERE id = $1 AND ${ownerWhere(2)} AND status = 'building'`, [exportId, ...values])
        // The layer or map was deleted (the row was deleted too)
        if (!self?.raster) { throw new LayerError("not_found", 404, `${ownerLabel(owner)} not found`) }
        const variant = self.raster
        const auto = self.auto === true
        // An automatic export defers to a newer automatic raster row if there is one (same 3 checks as superseded in runPmtilesExport)
        const handedOver = async (): Promise<boolean> => {
            if (!auto || !await First(`SELECT 1 AS found FROM $T{pmtiles_exports} WHERE layer_id = $1 AND auto AND raster IS NOT NULL AND id > $2 LIMIT 1`, [owner.layerId, exportId])) { return false }
            await Query({
                text: `UPDATE $T{pmtiles_exports} SET status = 'error', error_message = $1, updated_at = clock_timestamp() WHERE id = $2 AND ${ownerWhere(3)} AND status = 'building'`,
                values: ["superseded by a newer auto export of this layer", exportId, ...values],
            })
            return true
        }
        if (await handedOver()) { return }
        if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
        const destination = ResolveDestination(destinationName, "pmtiles")
        if (auto) { checkAutoDestination(destination) }
        // If the subject changed while queued, write with the subject at start
        const subject = owner.mapUid ? await MapRasterSubject(owner.mapUid, timeout) : await LayerRasterSubject(owner.layerId!, {}, timeout)
        const target = subject.target
        await Query({ text: `UPDATE $T{pmtiles_exports} SET generation = $1 WHERE id = $2`, values: [subject.generation, exportId] })
        const bbox = await subject.dataBbox()
        if (!bbox) { throw new LayerError("export_empty", 422, `${subject.what} has no rows to export`) }
        const gridCount = CountTiles(bbox, self.min_zoom, self.max_zoom)
        const tilesLimit = _.toNumber(process.env.PMTILES_MAX_TILES) || 200_000
        if (gridCount > tilesLimit) {
            throw new LayerError("export_too_large", 422, `export would produce ${gridCount} tiles (limit ${tilesLimit}); narrow the zoom range`)
        }

        const head = `${subject.version}-${target.styleHash}${RasterVariantSuffix(variant)}`
        const version = `${head}.${variant.format}`
        const dir = path.join(pmtilesDir(), ...TenantPathSegments(), ...ownerSegments(owner))
        await fsp.mkdir(dir, { recursive: true })
        const filePath = path.join(dir, destination ? `${version}-export-${exportId}.pmtiles` : auto ? `${version}-auto-${exportId}.pmtiles` : `${version}.pmtiles`)
        const writePath = writePathOf(filePath, exportId, !destination && !auto)
        await _.swallow(() => fsp.unlink(writePath))
        fileWriter = new ClosableFileWriter(writePath)
        cleanup = writePath
        const writer = new S2PMTilesWriter(fileWriter, variant.format === "webp" ? TileType.Webp : TileType.Png, Compression.None)
        const metadataBuilder = new MetadataBuilder()
        metadataBuilder.setName(subject.name)
        metadataBuilder.setExtension(variant.format)
        metadataBuilder.setScheme("xyz")
        // Images drawn on transparency (the MBTiles convention: overlay)
        metadataBuilder.setType("overlay")

        let tileCount = 0
        let sinceProgress = 0
        let writtenMinZoom = Infinity
        let writtenMaxZoom = -Infinity
        // Drawing runs in parallel (up to the number of workers); writing is one tile at a time (writer.writeTileXYZ advances the write position in order)
        let writing: Promise<void> = Promise.resolve()
        const stale = (): LayerError => new LayerError("export_stale", 409, `${subject.what} changed while exporting raster tiles (its data, style or cache_buster); export again`)
        const assertSame = async (): Promise<void> => {
            const now = await subject.current()
            if (now.paramHash !== target.paramHash || now.styleHash !== target.styleHash) { throw stale() }
        }
        const threads = SeedConcurrency()
        await DrainTiles({
            tiles: EnumerateTiles(bbox, self.min_zoom, self.max_zoom, subject.hasData),
            threads,
            allowed: () => threads,
            render: async t => {
                const { buffer, empty, fromCache } = await ExportRasterTile(target, t.z, t.x, t.y, variant)
                if (empty) { return "empty" }
                writing = writing.then(async () => {
                    await writer.writeTileXYZ(t.z, t.x, t.y, buffer)
                    metadataBuilder.addTileWM(t.z, t.x, t.y, tileToLngLatBounds(t.z, t.x, t.y))
                    writtenMinZoom = Math.min(writtenMinZoom, t.z)
                    writtenMaxZoom = Math.max(writtenMaxZoom, t.z)
                    tileCount++
                })
                await writing
                return fromCache ? "cached" : "rendered"
            },
            onTile: async () => {
                if (++sinceProgress < PROGRESS_EVERY) { return }
                sinceProgress = 0
                await assertSame()
                await Query({ text: `UPDATE $T{pmtiles_exports} SET updated_at = clock_timestamp() WHERE id = $1`, values: [exportId] })
            },
            // The generation table of the cache being checked for rows is gone: the layer was rebuilt (for a map, MapRasterSubject looks it up again)
            mapError: e => owner.layerId && PgErrorCode(e) === "42P01" ? stale() : e,
        })
        await writing
        await assertSame()
        if (tileCount === 0) { throw new LayerError("export_empty", 422, `${subject.what} has no tiles to export at zoom ${self.min_zoom}-${self.max_zoom}`) }
        const metadata = metadataBuilder.commit()
        metadata.minzoom = writtenMinZoom
        metadata.maxzoom = writtenMaxZoom
        // Readers render this as HTML, so only text and links (same as tiles.json of seed)
        if (subject.attribution.length) { metadata.attribution = SafeAttribution(subject.attribution.join(" / ")) }
        await writer.commit(metadata)
        await fileWriter.writeMagic()
        await fileWriter.writeBounds(bbox, writtenMinZoom, writtenMaxZoom)
        fileWriter.close()

        if (destination && destination.type !== "download") {
            // The key includes the zoom range (same as MVT). An automatic export overwrites latest.
            const key = DestinationKey(destination, ...subject.segments, auto ? autoLatestRasterFile(variant) : `${head}-z${self.min_zoom}-${self.max_zoom}.${variant.format}.pmtiles`)
            if (await handedOver()) { return }
            if (!await stillBuilding()) { throw superseded() }
            await OpenDestinationWriter(destination).putFile(key, filePath, { contentType: "application/vnd.pmtiles" })
            await activate("location = $1, tile_url = $2, tile_count = $3, version = $4", [key, DestinationUrl(destination, key), tileCount, version])
            if (auto) { await pruneAutoExports(owner.layerId!, exportId, true) }
            return
        }
        if (destination) {
            await activate("file_path = $1, tile_count = $2, version = $3", [filePath, tileCount, version])
            cleanup = null
            return
        }
        // A map's URL uses public_id, as images do (after a rebuild the previous URL becomes 404)
        const urlBase = `${TenantUrlPrefix()}/pmtiles/${owner.mapUid ? `_maps/${subject.name}` : owner.layerId}`
        const tileUrl = `${urlBase}/${auto ? autoLatestRasterFile(variant) : `${version}.pmtiles`}`
        if (await handedOver()) { return }
        await commitWritten(writePath, filePath)
        // After the swap, a failure of the finished record does not delete it (same generation and version contents; the previous row serves the same name)
        cleanup = filePath === writePath ? cleanup : null
        await activate("file_path = $1, tile_url = $2, tile_count = $3, version = $4", [filePath, tileUrl, tileCount, version])
        cleanup = null
        if (auto) { await pruneAutoExports(owner.layerId!, exportId, true) }
    } catch (e) {
        const err = await toLayerError(e)
        await _.swallow(() => Query({
            text: `UPDATE $T{pmtiles_exports} SET status = 'error', error_message = $1 WHERE id = $2 AND ${ownerWhere(3)} AND status = 'building'`,
            values: [err.message, exportId, ...values],
        }))
        throw err
    } finally {
        heartbeat.stop()
        fileWriter?.close()
        if (cleanup) { await _.swallow(() => fsp.unlink(cleanup!)) }
    }
}

/** Creates the pmtiles_exports row (building). Shared by manual and automatic exports. */
const insertExportRow = async (p: {
    layerId: string | null; mapUid?: string | null; generation: number; minZoom: number; maxZoom: number; destination: string | null; auto: boolean
    raster?: RasterVariant | null
}): Promise<{ id: string; job_uid: string }> => {
    // Previously gen_uid() looked up pgcrypto's gen_random_bytes() through search_path, so GetClient(), which does not change search_path, was used.
    // Now gen_uid() uses PG core's gen_random_uuid() (search_path = pg_catalog) and works on either connection.
    // GetClient() is kept to match the INSERT functions in `manager/layer.ts` (CreateLayer and others).
    const insertClient = await GetClient()
    try {
        const row = await First<{ id: string; job_uid: string }>(
            `INSERT INTO $T{pmtiles_exports} (layer_id, map_uid, generation, min_zoom, max_zoom, status, destination, auto, raster)
             VALUES ($1, $2, $3, $4, $5, 'building', $6, $7, $8) RETURNING id, job_uid`,
            [p.layerId, p.mapUid ?? null, p.generation, p.minZoom, p.maxZoom, p.destination, p.auto, p.raster ? _.jsonStringify(p.raster) : null], insertClient,
        )
        if (!row) { throw new LayerError("system_error", 500, "failed to create pmtiles_exports row") }
        return row
    } finally {
        await _.swallow(() => insertClient.end())
    }
}

/** Zoom range of the body (defaults to 0-14) */
const parseZoomRange = (input: CreatePmtilesExportInput): { minZoom: number; maxZoom: number } => {
    const minZoom = input.min_zoom ?? 0
    const maxZoom = input.max_zoom ?? 14
    if (!Number.isInteger(minZoom) || !Number.isInteger(maxZoom) || minZoom < 0 || maxZoom > 24 || minZoom > maxZoom) {
        throw new LayerError("invalid_parameter", 422, "min_zoom/max_zoom must satisfy 0 <= min_zoom <= max_zoom <= 24")
    }
    return { minZoom, maxZoom }
}

/** Creates a raster export row; async enqueues it and sync writes in place (shared by layers and maps) */
const startRasterExport = async (
    owner: PmtilesOwner, p: { generation: number; minZoom: number; maxZoom: number; destination: Destination | null; raster: RasterVariant; mode: "sync" | "async" },
): Promise<PmtilesExportResult> => {
    const destination = p.destination?.name ?? null
    const row = await insertExportRow({ layerId: owner.layerId, mapUid: owner.mapUid, generation: p.generation, minZoom: p.minZoom, maxZoom: p.maxZoom, destination, auto: false, raster: p.raster })
    if (p.mode === "async") {
        await EnqueuePmtilesExport({
            export_id: row.id, layer_id: owner.layerId, map_uid: owner.mapUid, raster: true, destination, geom_column: "", generation: p.generation,
            min_zoom: p.minZoom, max_zoom: p.maxZoom,
        })
        const statusUrl = owner.mapUid ? `${TenantUrlPrefix()}/maps/${owner.mapUid}/jobs/${row.job_uid}` : jobStatusUrl(owner.layerId!, row.job_uid)
        return {
            mode: "async", ...(owner.mapUid ? { map_uid: owner.mapUid } : { layer_id: owner.layerId! }), job_uid: row.job_uid, status: "building", job_status_url: statusUrl,
        }
    }
    await runRasterPmtilesExport(row.id, owner, destination)
    return { mode: "sync", row: (await fetchExportRow(row.id))! }
}

/**
 * `POST /layers/:id/export/pmtiles`. If the body has format (png, webp) it is a raster export: a style is required (404 no_style otherwise),
 * and layers with direct are accepted. A role that strict mode does not allow to be served gets no result, same as delivery.
 */
export const CreatePmtilesExport = async (layerId: string, input: CreatePmtilesExportInput): Promise<PmtilesExportResult> => {
    // The destination is only a registered name (destination.ts). An unregistered name is 400.
    const destination = ResolveDestination(input.destination, "pmtiles")
    const { minZoom, maxZoom } = parseZoomRange(input)
    const raster = ParseRasterVariant(input)

    const mc = await First<AnyObject>(
        `SELECT geom_column FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`, layerId,
    )
    if (!mc) { throw new LayerError("not_found", 404) }

    if (raster) {
        if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
        // The subject to draw must be creatable (style, role allowed to be served; ResolveRenderContext returns 404 for a missing layer or one before rebuild)
        const subject = await LayerRasterSubject(layerId, {}, { statementTimeoutMs: SeedStatementTimeoutMs() })
        return startRasterExport({ layerId, mapUid: null }, { generation: subject.generation, minZoom, maxZoom, destination, raster, mode: input.mode ?? "sync" })
    }

    const mq = await First<{ generation: number; effective_strategy: string }>(
        `SELECT generation, effective_strategy FROM $T{materialized_queries} WHERE layer_id = $1 AND status = 'active'`, layerId,
    )
    if (!mq) { throw new LayerError("export_not_applicable", 409, `layer "${layerId}" has no active build`) }
    if (mq.effective_strategy !== "cache") {
        throw new LayerError("export_not_applicable", 409, `pmtiles export requires cache_mode="cache" (layer is "${mq.effective_strategy}")`)
    }

    const exportRow = await insertExportRow({ layerId, generation: mq.generation, minZoom, maxZoom, destination: destination?.name ?? null, auto: false })

    const mode = input.mode ?? "sync"
    if (mode === "async") {
        const data: PmtilesExportJobData = {
            export_id: exportRow.id, layer_id: layerId, destination: destination?.name ?? null, geom_column: mc.geom_column,
            generation: mq.generation, min_zoom: minZoom, max_zoom: maxZoom,
        }
        await EnqueuePmtilesExport(data)
        return { mode: "async", layer_id: layerId, job_uid: exportRow.job_uid, status: "building", job_status_url: jobStatusUrl(layerId, exportRow.job_uid) }
    }

    await runPmtilesExport(exportRow.id, layerId, mc.geom_column, mq.generation, minZoom, maxZoom, destination?.name ?? null)
    const row = await fetchExportRow(exportRow.id)
    return { mode: "sync", row: row! }
}

/**
 * `POST /maps/:map_uid/export/pmtiles`. Raster PMTiles for a whole map (format is png or webp; defaults to png).
 * 404 if the map has no style. If it contains layers of a role that strict mode does not allow to be served, no result, same as delivery.
 */
export const CreateMapPmtilesExport = async (mapUid: string, input: CreatePmtilesExportInput): Promise<PmtilesExportResult> => {
    if (input.format === "pbf") { throw new LayerError("invalid_parameter", 422, "maps are exported as raster tiles (format png or webp)") }
    const destination = ResolveDestination(input.destination, "pmtiles")
    const { minZoom, maxZoom } = parseZoomRange(input)
    const raster = ParseRasterVariant({ ...input, format: input.format ?? "png" })!
    if (!RasterEnabled()) { throw new LayerError("raster_disabled", 501, "raster tiles are not enabled (RENDER_URL is not set)") }
    const map = await GetMapStyleByUid(mapUid)
    if (!map) { throw new LayerError("no_style", 404, `map "${mapUid}" has no style for raster tiles`) }
    await AssertMapServable(map.map_uid, map.layer_ids)
    return startRasterExport({ layerId: null, mapUid: map.map_uid }, { generation: 0, minZoom, maxZoom, destination, raster, mode: input.mode ?? "sync" })
}

/** Body of the work called from the BullMQ Worker (pmtiles-export queue) */
export const ProcessPmtilesExportJob = async (data: PmtilesExportJobData): Promise<void> => {
    if (data.raster || data.map_uid) {
        await runRasterPmtilesExport(data.export_id, { layerId: data.layer_id ?? null, mapUid: data.map_uid ?? null }, data.destination ?? null)
        return
    }
    await runPmtilesExport(data.export_id, data.layer_id!, data.geom_column, data.generation, data.min_zoom, data.max_zoom, data.destination ?? null)
}

/** PMTiles file to serve (`GET /pmtiles/...`). grant is the result of the permission check (it changes the cache headers). */
export interface PmtilesFile {
    path: string
    grant: TileGrant
}

/**
 * Checks that the layer's PMTiles row may be served (a role that strict mode does not allow to be served, and the permission grant) and returns the file.
 * null if there is no row or no file (a missing one is 404 before the permission check, so existence is not hidden).
 */
const layerPmtilesFile = async (
    layerId: string, row: { file_path: string; pg_role: string | null; visibility: LayerVisibility } | null, access: TileAccess,
): Promise<PmtilesFile | null> => {
    if (!row) { return null }
    // As with tiles, a layer of a role that strict mode does not allow to be served (not in roles, or no role) is 403
    // (exports made in simple mode were skipped by the rebuild at strict-mode startup and remained).
    AssertServableRole(row.pg_role)
    const filePath = await ownedPmtilesPath(row.file_path, { layerId, mapUid: null })
    return filePath ? { path: filePath, grant: await AssertTileAccess(layerId, row.visibility, access) } : null
}

/** For `GET /pmtiles/:layer_id/:generation.pmtiles` (no authentication). null if missing or unfinished. Exports with a destination (download too) are not served. */
export const GetPmtilesFilePath = async (layerId: string, generation: number, access: TileAccess): Promise<PmtilesFile | null> => {
    const row = await First<{ file_path: string; pg_role: string | null; visibility: LayerVisibility }>(
        `SELECT e.file_path, mc.pg_role, mc.visibility FROM $T{pmtiles_exports} e JOIN $T{map_configs} mc ON mc.layer_id = e.layer_id AND mc.deleted_at IS NULL
         WHERE e.layer_id = $1 AND e.generation = $2 AND e.status = 'active' AND e.destination IS NULL AND e.raster IS NULL ORDER BY e.id DESC LIMIT 1`,
        [layerId, generation],
    )
    return layerPmtilesFile(layerId, row, access)
}

/** For `GET /pmtiles/:layer_id/latest.pmtiles` (no authentication): the last finished automatic export in the default location. null if none. */
export const GetLatestAutoPmtilesFilePath = async (layerId: string, access: TileAccess): Promise<PmtilesFile | null> => {
    const row = await First<{ file_path: string; pg_role: string | null; visibility: LayerVisibility }>(
        `SELECT e.file_path, mc.pg_role, mc.visibility FROM $T{pmtiles_exports} e JOIN $T{map_configs} mc ON mc.layer_id = e.layer_id AND mc.deleted_at IS NULL
         WHERE e.layer_id = $1 AND e.auto AND e.status = 'active' AND e.destination IS NULL AND e.file_path IS NOT NULL AND e.raster IS NULL ORDER BY e.id DESC LIMIT 1`,
        [layerId],
    )
    return layerPmtilesFile(layerId, row, access)
}

/** For `GET /pmtiles/:layer_id/:version.pmtiles` (manual raster exports; no authentication). version is the row's version (`{generation}-...{@2x}{-c64}.{format}`). */
export const GetRasterPmtilesFilePath = async (layerId: string, version: string, access: TileAccess): Promise<PmtilesFile | null> => {
    const row = await First<{ file_path: string; pg_role: string | null; visibility: LayerVisibility }>(
        `SELECT e.file_path, mc.pg_role, mc.visibility FROM $T{pmtiles_exports} e JOIN $T{map_configs} mc ON mc.layer_id = e.layer_id AND mc.deleted_at IS NULL
         WHERE e.layer_id = $1 AND e.version = $2 AND e.raster IS NOT NULL AND NOT e.auto AND e.status = 'active' AND e.destination IS NULL
         ORDER BY e.id DESC LIMIT 1`,
        [layerId, version],
    )
    return layerPmtilesFile(layerId, row, access)
}

/** For `GET /pmtiles/:layer_id/latest{@2x}{-c64}.{format}.pmtiles` (no authentication): the last finished automatic raster export. null if the name differs from the current form. */
export const GetLatestAutoRasterPmtilesFilePath = async (layerId: string, fileName: string, access: TileAccess): Promise<PmtilesFile | null> => {
    const row = await First<{ file_path: string; pg_role: string | null; visibility: LayerVisibility; raster: RasterVariant }>(
        `SELECT e.file_path, mc.pg_role, mc.visibility, e.raster FROM $T{pmtiles_exports} e JOIN $T{map_configs} mc ON mc.layer_id = e.layer_id AND mc.deleted_at IS NULL
         WHERE e.layer_id = $1 AND e.auto AND e.raster IS NOT NULL AND e.status = 'active' AND e.destination IS NULL AND e.file_path IS NOT NULL
         ORDER BY e.id DESC LIMIT 1`,
        [layerId],
    )
    if (!row || autoLatestRasterFile(row.raster) !== fileName) { return null }
    return layerPmtilesFile(layerId, row, access)
}

/**
 * For `GET /pmtiles/_maps/:public_id/:version.pmtiles` (a map's raster; no authentication). public_id is the same as in the image URL (after a rebuild the old id is 404).
 * If the map contains layers of a role that strict mode does not allow to be served, no result, same as the map's image. A map with a private layer needs a grant (l is map:<public_id>).
 */
export const GetMapPmtilesFilePath = async (publicId: string, version: string, access: TileAccess): Promise<PmtilesFile | null> => {
    const map = await GetMapStyle(publicId)
    if (!map) { return null }
    const row = await First<{ file_path: string }>(
        `SELECT file_path FROM $T{pmtiles_exports}
         WHERE map_uid = $1 AND version = $2 AND status = 'active' AND destination IS NULL ORDER BY id DESC LIMIT 1`,
        [map.map_uid, version],
    )
    if (!row) { return null }
    await AssertMapServable(map.map_uid, map.layer_ids)
    const filePath = await ownedPmtilesPath(row.file_path, { layerId: null, mapUid: map.map_uid })
    return filePath ? { path: filePath, grant: await AssertMapAccess(map, access) } : null
}

/** `GET /maps/:map_uid/jobs/:job_uid`: the map's PMTiles export row (null if none; seed rows are FindMapSeedJob) */
export const FindMapPmtilesJob = (mapUid: string, jobUid: string): Promise<AnyObject | null> =>
    First<AnyObject>(
        `SELECT map_uid, job_uid, status, min_zoom, max_zoom, raster, destination, location, tile_url, tile_count, built_at, error_message
         FROM $T{pmtiles_exports} WHERE map_uid = $1 AND job_uid = $2`,
        [mapUid, jobUid],
    )

/** For `GET /maps/:map_uid/jobs/:job_uid/file` (Bearer): the map's PMTiles with destination download (same as GetPmtilesDownloadPath) */
export const GetMapPmtilesDownloadPath = async (mapUid: string, jobUid: string, keyless = false): Promise<string | null> => {
    const row = await First<{ file_path: string | null; destination: string | null }>(
        `SELECT file_path, destination FROM $T{pmtiles_exports} WHERE map_uid = $1 AND job_uid = $2 AND status = 'active' AND destination IS NOT NULL`,
        [mapUid, jobUid],
    )
    if (row && keyless) { AssertDestinationOpenToKeyless(row.destination) }
    return ownedPmtilesPath(row?.file_path, { layerId: null, mapUid })
}

/** Settings of automatic exports (auto_pmtiles_max_zoom, auto_pmtiles_destination, auto_pmtiles_raster of map_configs; auto_pmtiles in the API) */
export interface AutoPmtilesSetting {
    max_zoom: number
    /** Destination name (s3, dir). null is the default (PMTILES_DIR, GET /pmtiles/:layer_id/latest.pmtiles). */
    destination: string | null
    /**
     * Raster form (`{ format, ratio?, colors? }`). If set, a raster PMTiles is also written next to the MVT with the same zoom range and destination
     * (the latest is `latest{@2x}{-c64}.{format}.pmtiles`), when the generation changes and when the style changes (raster only). null is MVT only.
     */
    raster: RasterVariant | null
}

const AUTO_PMTILES_KEYS = ["max_zoom", "destination", "raster"]

/**
 * Validates auto_pmtiles in the body (invalid -> 422; unregistered destination -> 400). null or omitted means "off".
 * `{ max_zoom: 0-24, destination?: destination name | null, raster?: { format, ratio?, colors? } | null }`. The destination must be usable for pmtiles and not download.
 */
export const CheckAutoPmtiles = (v: unknown): AutoPmtilesSetting | null => {
    if (_.isNil(v)) { return null }
    const o = v as AnyObject
    if (!_.isPlainObject(o) || Object.keys(o).some(k => !AUTO_PMTILES_KEYS.includes(k))
        || !Number.isInteger(o.max_zoom) || o.max_zoom < 0 || o.max_zoom > 24
        || (!_.isNil(o.destination) && typeof o.destination !== "string")
        || (!_.isNil(o.raster) && !_.isPlainObject(o.raster))) {
        throw new LayerError("invalid_parameter", 422, "auto_pmtiles must be null or { max_zoom: integer 0-24, destination?: string | null, raster?: { format, ratio?, colors? } | null }")
    }
    const raster = _.isNil(o.raster) ? null : ParseRasterVariant(o.raster as AnyObject, "auto_pmtiles.raster: ")
    if (!_.isNil(o.raster) && !raster) { throw new LayerError("invalid_parameter", 422, "auto_pmtiles.raster.format must be png or webp") }
    const destination = ResolveDestination(o.destination, "pmtiles")
    checkAutoDestination(destination)
    return { max_zoom: o.max_zoom, destination: destination?.name ?? null, raster }
}

/** Converts the saved automatic export settings to the API shape (off if max_zoom is NULL) */
export const ToAutoPmtiles = (maxZoom: number | null | undefined, destination: string | null | undefined, raster: RasterVariant | null | undefined): AutoPmtilesSetting | null =>
    _.isNil(maxZoom) ? null : { max_zoom: maxZoom, destination: destination ?? null, raster: raster ?? null }

/**
 * Automatic PMTiles re-export: right after the cache generation changes (after_build.ts; after COMMIT and PutLayerMeta), and when a settings-only PATCH changes the settings,
 * enqueues a job that exports z0 to max_zoom of that generation (the data extent).
 * - If the count exceeds PMTILES_MAX_TILES, an error row is kept and nothing is written (the rebuild still succeeds). Visible in the layer row (auto_pmtiles_last of GET /layers).
 * - Enqueued with a delay of LAYER_META_LOCAL_TTL_SECONDS (same as automatic seed; HoldLiveCacheTable also waits, but without blocking a worker while waiting).
 * - If it was rebuilt again while waiting, the earlier one defers to the newer one and writes nothing (the start of runPmtilesExport).
 */
export const ScheduleAutoPmtilesExport = async (layerId: string, meta: LayerMeta): Promise<void> => {
    await scheduleAutoExports(layerId, meta, { vector: true })
}

/**
 * Enqueues only the raster of automatic exports: when the layer's style changes (a settings-only PATCH in layer.ts).
 * A style change does not change the tile contents (MVT), so the MVT is not exported again.
 */
export const ScheduleAutoRasterPmtilesExport = async (layerId: string, meta: LayerMeta): Promise<void> => {
    await scheduleAutoExports(layerId, meta, { vector: false })
}

/**
 * Enqueues automatic exports (the MVT, plus a raster of that form if auto_pmtiles_raster is set). The raster has the same zoom range and destination, in a separate row and a separate latest.
 * Nothing is enqueued (only logged) for a setup that cannot produce rasters (no RENDER_URL) or a layer without a style (same as automatic seed rasters).
 */
const scheduleAutoExports = async (layerId: string, meta: LayerMeta, { vector }: { vector: boolean }): Promise<void> => {
    if (meta.effective_strategy !== "cache") { return }
    const config = await First<{
        geom_column: string; auto_pmtiles_max_zoom: number | null; auto_pmtiles_destination: string | null; auto_pmtiles_raster: RasterVariant | null; has_style: boolean
    }>(
        `SELECT geom_column, auto_pmtiles_max_zoom, auto_pmtiles_destination, auto_pmtiles_raster, jsonb_typeof(style) = 'object' AS has_style
         FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`, layerId)
    if (!config || _.isNil(config.auto_pmtiles_max_zoom)) { return }
    const raster = config.auto_pmtiles_raster && RasterEnabled() && config.has_style ? config.auto_pmtiles_raster : null
    if (config.auto_pmtiles_raster && !raster) {
        console.warn("[PMTILES]", "auto export of raster tiles skipped (RENDER_URL is not set or the layer has no style)", layerId)
    }
    for (const r of [...(vector ? [null] : []), ...(raster ? [raster] : [])]) {
        const row = await insertExportRow({
            layerId, generation: meta.matview_generation, minZoom: 0, maxZoom: config.auto_pmtiles_max_zoom, destination: config.auto_pmtiles_destination, auto: true, raster: r,
        })
        await EnqueuePmtilesExport({
            export_id: row.id, layer_id: layerId, destination: config.auto_pmtiles_destination, geom_column: config.geom_column,
            generation: meta.matview_generation, min_zoom: 0, max_zoom: config.auto_pmtiles_max_zoom, ...(r ? { raster: true } : {}),
        }, { delayMs: LayerMetaLocalTtlSeconds() * 1000 })
    }
}

/** Destination of the layer's automatic export (null if none, the default location, or no layer). Used to check a keyless PATCH. */
export const AutoPmtilesDestinationOf = async (layerId: string): Promise<string | null> => {
    const row = await First<{ auto_pmtiles_destination: string | null }>(
        `SELECT auto_pmtiles_destination FROM $T{map_configs} WHERE layer_id = $1 AND deleted_at IS NULL`, layerId)
    return row?.auto_pmtiles_destination ?? null
}

/**
 * For `GET /layers/:id/jobs/:job_uid/file` (Bearer): a download PMTiles kept locally with a destination. null if missing or unfinished.
 * For keyless (an endpoint without a key), only destinations with keyless: true; others are 403.
 */
export const GetPmtilesDownloadPath = async (layerId: string, jobUid: string, keyless = false): Promise<string | null> => {
    const row = await First<{ file_path: string | null; destination: string | null }>(
        `SELECT file_path, destination FROM $T{pmtiles_exports} WHERE layer_id = $1 AND job_uid = $2 AND status = 'active' AND destination IS NOT NULL`,
        [layerId, jobUid],
    )
    if (row && keyless) { AssertDestinationOpenToKeyless(row.destination) }
    return ownedPmtilesPath(row?.file_path, { layerId, mapUid: null })
}
