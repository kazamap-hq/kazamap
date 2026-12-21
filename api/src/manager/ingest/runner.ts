import { existsSync } from "node:fs"
import path from "node:path"
import { ImportPlan, ImportProgress, ImportSplitMeta, ImportSummary } from "kazamap-shared/types/import"
import { RunReadInChild } from "./child"
import { IngestError } from "./error"
import { FetchScenarioSources } from "./scenario_fetch"
import { SourceFile, UploadSourceInputs } from "./source"
import { RasterIngestRunner } from "./raster"
import { GetImportConfig, ImportRow, ImportTempDir, SourceMaxBytes } from "./store"
import { FetchUrlSources } from "./url_fetch"
import { WriteImport, WriteTableCreate, WriteTableSplit } from "./write"
import { ExistingColumnTypes, ExistingMultiGeometryColumns, ExternalImportTarget } from "./target"
import { GetImportReportStorage } from "./report"
import { AuditLog } from "@src/manager/audit_log"
import { BumpTableLayers } from "@src/manager/table_layer"
import { EnsureRegionMasters } from "@src/manager/region_masters"

// Runs one import: fetch the sources in the parent (scenario sources in scenario_fetch.ts, URLs in url_fetch.ts),
// preprocess (source.ts) and read / convert with DuckDB (read.ts) in a child process, then write to PG in the parent (write.ts).
// The worker (worker/ingest.ts) owns the state transitions, cancellation and temp directory cleanup; this file only does the work.

export interface IngestContext {
    row: ImportRow
    /** Uploaded files. Empty for URL and scenario imports. Can be several when the browser extracted them from a zip */
    sourcePaths: string[]
    /** Aborted on cancel (DELETE /imports/:id). A cancel from another process arrives within a second */
    signal: AbortSignal
    progress: (p: ImportProgress) => Promise<void>
}

export interface IngestResult {
    row_count: number | null
    table_uid: string | null
    /** Raster imports: the uid in kazamap_meta.rasters */
    raster_uid: string | null
    summary: ImportSummary | null
}

export type IngestRunner = (ctx: IngestContext) => Promise<IngestResult>

/**
 * Imports into a PG table (vector GIS and tabular files).
 * raster.ts also calls it, with a rebuilt Plan, to turn a raster into table data; splitMeta is then properties.split for tables_info.
 */
export const TableIngestRunner = async ({ row, sourcePaths, signal, progress }: IngestContext, options: { splitMeta?: ImportSplitMeta } = {}): Promise<IngestResult> => {
    const plan = row.plan
    if (plan.kind !== "table") {
        throw new IngestError("unsupported_kind")
    }
    const workDir = ImportTempDir(row.uid)
    const config = GetImportConfig()
    const { max_upload_bytes } = config
    let sources: SourceFile[]
    if (plan.source.type === "scenario") {
        // Fetched in the parent: the child never goes out to the network. Only the scenario's fixed URLs are fetched
        sources = await FetchScenarioSources(plan, workDir, { maxBytes: max_upload_bytes, signal, progress: p => { progress(p).catch(() => undefined) }, denyHosts: config.url.deny_hosts })
    } else if (plan.source.type === "url") {
        // URL imports are also fetched in the parent, through the SSRF checks of safe_fetch.ts
        sources = await FetchUrlSources(plan, workDir, { signal, progress: p => { progress(p).catch(() => undefined) } })
    } else {
        if (sourcePaths.length === 0 || !sourcePaths.every(p => existsSync(p))) {
            throw new IngestError("missing_file")
        }
        // One source per input for source.entries / source.layers. With several uploaded files, from the zip that holds the inputs
        sources = await UploadSourceInputs(plan, sourcePaths)
    }
    // Reading (preprocessing, DuckDB / GDAL) runs in a child process, so a native crash does not take down the API (child.ts)
    const copyFile = path.join(workDir, "rows.copy")
    const read = await RunReadInChild({
        plan,
        sources,
        workDir,
        copyFile,
        // Unzip limit is 20x the actual size. This passes the size limit of the fetched file (import.url.max_bytes for URLs, import.upload.max_bytes for uploads), so it never exceeds 20x that (UnzipLimit in source.ts)
        maxExtractBytes: SourceMaxBytes(plan),
        userUid: row.created_user_uid,
        // Re-imports read with the column types of the existing table
        columnTypes: await ExistingColumnTypes(plan),
        // Into an existing Multi geometry column, single-part Multi geometries are kept as Multi instead of being reduced to the single type
        keepMultiColumns: await ExistingMultiGeometryColumns(plan),
        // For an external table, the file's kz_uid is read as a plain column (src_kz_uid). Raster tables (splitMeta) are never written to external tables
        externalTarget: !options.splitMeta && await ExternalImportTarget(plan),
        memoryLimit: config.memory_limit,
    }, signal, p => { progress(p).catch(() => undefined) }, config.read_timeout_ms)
    signal.throwIfAborted()
    const written = await WriteImport({
        plan, pgRole: row.pg_role, userUid: row.created_user_uid, read: { ...read, copyFile, geocodeReportFile: path.join(workDir, "geocode_unmatched.csv") }, signal, progress,
        splitMeta: options.splitMeta,
    })
    // After a replace or a new version, bump cache_buster of the table's direct layers so stale tiles are not served. A failure here does not fail the import
    if (written.sync && written.tableUid) { await BumpTableLayers(written.tableUid) }
    // Store the list of unmatched addresses as a report. The import is already committed, so failing to store it does not fail the import
    let unmatchedReport: { addresses: number } | null = null
    if (written.geocodeReport) {
        try {
            await GetImportReportStorage().put(written.geocodeReport.file, row.uid, "geocode_unmatched.csv")
            unmatchedReport = { addresses: written.geocodeReport.addresses }
        } catch (e) {
            console.warn("[Ingest]", "failed to store the geocode report", row.uid, e)
        }
    }
    // Include the geocoding level and address columns added inside PG. When the table was split by world grid square inside PG, the grid code column too
    const columns = written.split?.columns ?? (read.geocode
        ? [...read.columns, ...[read.geocode.levelColumn, read.geocode.addressColumn].filter((n): n is string => n !== null).map(name => ({ name, type: "text" as const }))]
        : read.columns)
    // Rows cut at the antimeridian: the child counts geometries read by DuckDB, the writer counts code_join geometries built inside PG
    const antimeridianCut = read.antimeridianCut + (written.antimeridianCut ?? 0)
    return {
        row_count: written.split?.rows ?? read.rowCount,
        table_uid: written.tableUid,
        raster_uid: null,
        summary: {
            live_uid: written.liveUid,
            columns,
            // code_join and geocode geometries are built inside PG, so they come from the write result
            geometry: written.geometry
                ? { column: written.geometry.column, geom_type: written.geometry.geomType, srid: written.geometry.srid }
                : read.geometry && { column: read.geometry.column, geom_type: read.geometry.geomType, srid: read.geometry.srid },
            null_geometry_rows: written.nullGeometryRows ?? read.nullGeometryRows,
            transcoded_from: read.transcodedFrom,
            truncated_values: read.truncatedValues,
            ...(antimeridianCut ? { antimeridian_cut: antimeridianCut } : {}),
            ...(written.codeJoin ? { code_join: written.codeJoin } : {}),
            ...(written.geocode ? { geocode: { ...written.geocode, unmatched_report: unmatchedReport } } : {}),
            ...(written.sync ? { sync: written.sync } : {}),
        },
    }
}

/**
 * Splits an existing table by world grid square into a new table. Reads no file; everything happens inside PG (WriteTableSplit in write.ts).
 */
export const SplitTableIngestRunner = async ({ row, signal, progress }: IngestContext): Promise<IngestResult> => {
    const plan = row.plan
    if (plan.kind !== "split") {
        throw new IngestError("unsupported_kind")
    }
    const written = await WriteTableSplit({ plan, pgRole: row.pg_role, userUid: row.created_user_uid, signal, progress })
    if (written.sync) { await BumpTableLayers(written.tableUid) }
    return {
        row_count: written.rows,
        table_uid: written.tableUid,
        raster_uid: null,
        summary: {
            live_uid: null,
            columns: written.columns,
            geometry: { column: written.geometry.column, geom_type: written.geometry.geomType, srid: written.geometry.srid },
            null_geometry_rows: written.nullGeometryRows,
            transcoded_from: null,
            truncated_values: 0,
            split_table: { source_rows: written.sourceRows, rows: written.rows, part: written.part },
            ...(written.antimeridianCut ? { antimeridian_cut: written.antimeridianCut } : {}),
            ...(written.sync ? { sync: written.sync } : {}),
        },
    }
}

/**
 * Creates an empty table. Reads no file and no source table; everything happens inside PG (WriteTableCreate in write.ts).
 * The table has no rows, unless fill is master: then it gets the rows of a region master level.
 */
export const CreateTableIngestRunner = async ({ row, signal, progress }: IngestContext): Promise<IngestResult> => {
    const plan = row.plan
    if (plan.kind !== "create") {
        throw new IngestError("unsupported_kind")
    }
    const written = await WriteTableCreate({ plan, pgRole: row.pg_role, userUid: row.created_user_uid, signal, progress })
    return {
        // Number of rows inserted when created from a region master level
        row_count: written.rows,
        table_uid: written.tableUid,
        raster_uid: null,
        summary: {
            live_uid: written.liveUid,
            columns: written.columns,
            geometry: written.geometry && { column: written.geometry.column, geom_type: written.geometry.geomType, srid: written.geometry.srid },
            null_geometry_rows: 0,
            transcoded_from: null,
            truncated_values: 0,
        },
    }
}

/** Runner for each Plan kind (table = vector GIS and tabular / raster / split an existing table / create an empty table) */
const RUNNERS: Record<ImportPlan["kind"], IngestRunner> = {
    table: ctx => TableIngestRunner(ctx),
    raster: RasterIngestRunner,
    split: SplitTableIngestRunner,
    create: CreateTableIngestRunner,
}

/** table_mode for the audit log: the shape of the created table, or null for a raster stored only as a COG */
const auditTableMode = (plan: ImportPlan) =>
    plan.kind === "table" || plan.kind === "create" ? plan.table_mode : plan.kind === "split" || plan.table ? "plain" : null

/**
 * Default runner: dispatches on the Plan kind (RUNNERS).
 * When done, writes an audit log entry with the user who started it and the recorded role (imports.pg_role).
 * For scheduled imports, the user is the one who registered the schedule.
 */
export const DefaultIngestRunner: IngestRunner = async ctx => {
    const { row } = ctx
    // Copy the region masters if the copy is missing or outdated. A failure is only logged
    await EnsureRegionMasters()
    const result = await RUNNERS[row.plan.kind](ctx)
    AuditLog("IMPORTS", "import", { uid: row.created_user_uid, pgRole: row.pg_role }, {
        import_uid: row.uid, kind: row.plan.kind, table_uid: result.table_uid, raster_uid: result.raster_uid,
        table_mode: auditTableMode(row.plan), row_count: result.row_count,
    })
    return result
}
