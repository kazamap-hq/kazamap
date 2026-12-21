import { RasterReaderOf } from "kazamap-shared/plugin/registry"
import { IMPORT_SPLIT_VERTICES_DEFAULT, type ImportTargets, RASTER_NAME_MAX } from "kazamap-shared/types/import"
import { InitialTableName } from "./plan"
import type { RasterForm } from "./raster"
import type { RasterDetection } from "./raster_preview"

/** Initial settings for a raster file */
export const InitialRasterForm = (file: File, detection: Extract<RasterDetection, { kind: "raster" }>, targets?: ImportTargets | null): RasterForm => ({
    name: file.name.replace(/\.[^.]*$/, "").slice(0, RASTER_NAME_MAX),
    srid: "",
    sridConfirmed: false,
    override: false,
    resampling: "auto",
        // The DEM of Basic Map Information (Kiban Chizu Joho) uses the fine kind by default (same as the server's default)
    entry: RasterReaderOf(detection.format)?.defaultClass(detection.entries) ?? (detection.entries.length === 1 ? detection.entries[0] : null),
    cog: true,
    table: {
        enabled: false,
        schema: targets?.schemas.includes(targets.default_schema) ? targets.default_schema : targets?.schemas[0] ?? targets?.default_schema ?? "",
        table: InitialTableName(file.name),
        if_exists: "error",
        level: 3,
        method: "auto",
        band: 1,
        max_vertices: IMPORT_SPLIT_VERTICES_DEFAULT,
        code_column: "world_mesh",
        value_column: "value",
        part_column: "src_no",
    },
})
