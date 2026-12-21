import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import path from "node:path"
import _ from "ansuko"
import { Client, First, Query, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import {
    DATA_EXPORT_FINISHED_STATUSES, DataExportError, DataExportFormat, DataExportProgress, DataExportRecord, DataExportRequest, DataExportStatus, DataExportWarnings,
} from "kazamap-shared/types/data_export"
import { IsUid } from "kazamap-shared/uid"
import { IngestTempRoot } from "@src/manager/ingest/store"

// Records of data export jobs (kazamap_meta.exports: an immutable log plus the exports_live view) and their temp files. Same shape as imports.

/** Default time to keep finished files, in hours. */
const DEFAULT_TTL_HOURS = 24

/** Export settings (data_export in app.yaml) with defaults applied. */
export const GetDataExportConfig = () => {
    const config = (GetConfig<AppConfig>("app") || {}).data_export ?? {}
    return {
        ttl_hours: _.toNumber(config.ttl_hours) || DEFAULT_TTL_HOURS,
        concurrency: Math.max(1, _.toNumber(config.concurrency) || 1),
    }
}

// ------------------------------------------------------------------ temp files

/**
 * Root of the export temp directories (exports under the import temp directory). With several api instances this needs a shared volume,
 * like imports: the instance that wrote the file and the one serving the download can differ. Import cleanup only looks at directories
 * named by UID, so it does not touch this one.
 */
export const ExportTempRoot = () => path.join(IngestTempRoot(), "exports")

/** Directory of one export (<root>/<export_id>). export_id is a UID, so it only has characters that are safe in a path. */
export const ExportTempDir = (exportId: string) => {
    if (!IsUid(exportId)) {
        throw new Error(`invalid export id: ${exportId}`)
    }
    return path.join(ExportTempRoot(), exportId)
}

/** The produced file (<dir>/out/result.<format>). The name is fixed rather than the worker's file_name, so user-supplied characters never build a path. */
export const ExportResultPath = (exportId: string, format: DataExportFormat) =>
    path.join(ExportTempDir(exportId), "out", `result.${format}`)

/** Creates an empty temp directory for the export (removing any previous one). */
export const PrepareExportTempDir = (exportId: string) => {
    const dir = ExportTempDir(exportId)
    rmSync(dir, { recursive: true, force: true })
    mkdirSync(path.join(dir, "out"), { recursive: true })
    return dir
}

/** Removes the export's temp directory. */
export const RemoveExportTempDir = (exportId: string) => {
    rmSync(ExportTempDir(exportId), { recursive: true, force: true })
}

/** Removes the work files (CSV read from PG, DuckDB temp files, ...) and keeps only the produced file (out). */
export const RemoveExportWorkFiles = (exportId: string) => {
    const dir = ExportTempDir(exportId)
    for (const name of readdirSync(dir)) {
        if (name !== "out") { rmSync(path.join(dir, name), { recursive: true, force: true }) }
    }
}

/** Temp directories (export_id and last modified time). */
export const ListExportTempDirs = (): { exportId: string, mtimeMs: number }[] => {
    const root = ExportTempRoot()
    let entries: string[]
    try {
        entries = readdirSync(root)
    } catch {
        return []
    }
    return entries.flatMap(name => {
        try {
            const st = statSync(path.join(root, name))
            return st.isDirectory() && IsUid(name) ? [{ exportId: name, mtimeMs: st.mtimeMs }] : []
        } catch {
            return []
        }
    })
}

// ------------------------------------------------------------------ records

/** One row of exports_live (the raw DB shape). */
export interface ExportRow {
    uid: string
    status: DataExportStatus
    request: DataExportRequest
    pg_role: string | null
    format: DataExportFormat
    source_name: string | null
    table_uid: string | null
    file_name: string | null
    file_size: string | null
    row_count: string | null
    error: DataExportError | null
    /** api_key: accepted from an API key request (the worker compares the layer's role with the key's role). */
    properties: { warnings?: DataExportWarnings, api_key?: boolean } | null
    created_user_uid: string | null
    created_at: Date
    updated_at: Date
    started_at: Date | null
    finished_at: Date | null
}

const LIVE_COLUMNS = `
    uid, status, request, pg_role, format, source_name, table_uid, file_name, file_size, row_count, error, properties,
    created_user_uid, created_at, updated_at, started_at, finished_at`

/** Generates a new export id with the DB's gen_uid. */
export const GenerateExportId = async (client?: pgClient): Promise<string> =>
    (await First<{ uid: string }>("SELECT $T{gen_uid}() AS uid", [], client))!.uid

/** Records a new export (queued). */
export const InsertExport = async (values: {
    uid: string
    request: DataExportRequest
    pg_role: string | null
    source_name: string | null
    table_uid: string | null
    created_user_uid: string | null
    properties?: ExportRow["properties"]
}, client?: pgClient): Promise<void> => {
    await Query({
        text: `
            INSERT INTO $T{exports} (uid, created_user_uid, status, request, pg_role, format, source_name, table_uid, properties)
            VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8)`,
        values: [
            values.uid, values.created_user_uid, JSON.stringify(values.request), values.pg_role,
            values.request.format, values.source_name, values.table_uid, values.properties ? JSON.stringify(values.properties) : null,
        ],
    }, client)
}

/** The latest record for the uid, or null. */
export const GetExportRow = (uid: string, client?: pgClient) =>
    First<ExportRow>(`SELECT ${LIVE_COLUMNS} FROM $T{exports_live} WHERE uid = $1`, [uid], client)

/**
 * The user's own exports, newest first (admins also only see their own).
 * With pgRole, only exports made with that role (API key requests; null means exports without a role). undefined means all.
 */
export const ListExportRows = async (userUid: string, limit: number, pgRole?: string | null, client?: pgClient) =>
    await Rows<ExportRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{exports_live}
        WHERE created_user_uid = $1 AND ($3::boolean OR pg_role IS NOT DISTINCT FROM $4::text)
        ORDER BY created_at DESC, uid
        LIMIT $2`, [userUid, limit, pgRole === undefined, pgRole ?? null], client) ?? []

/** Exports that are not finished (cleanup looks for jobs that went missing). */
export const ListUnfinishedExportRows = async (client?: pgClient) =>
    await Rows<ExportRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{exports_live}
        WHERE NOT (status = ANY($1::text[]))`, [DATA_EXPORT_FINISHED_STATUSES], client) ?? []

/** Changes applied to the new version row; omitted fields keep the latest values. */
export interface ExportTransition {
    file_name?: string | null
    file_size?: number | null
    row_count?: number | null
    error?: DataExportError | null
    properties?: ExportRow["properties"]
    /** Set started_at / finished_at to clock_timestamp(). */
    start?: boolean
    finish?: boolean
}

/**
 * Changes the status by adding a new version row. Does nothing and returns null if the current status is not in from.
 * So that transitions of the same export (the worker's start and finish, and a cancel by DELETE) do not collide, the first row of the
 * uid is locked with FOR UPDATE before the latest row is read (same as TransitionImport for imports).
 */
export const TransitionExport = async (uid: string, from: DataExportStatus[], to: DataExportStatus, changes: ExportTransition = {}): Promise<ExportRow | null> => {
    const client = await Client(true)
    try {
        await Query({ text: "SELECT id FROM $T{exports} WHERE uid = $1 ORDER BY id LIMIT 1 FOR UPDATE", values: [uid] }, client)
        const inserted = await First<{ uid: string }>(`
            WITH latest AS (
                SELECT * FROM $T{exports} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1
            )
            INSERT INTO $T{exports} (
                uid, created_user_uid, properties, status, request, pg_role, format, source_name, table_uid,
                file_name, file_size, row_count, error, started_at, finished_at
            )
            SELECT
                l.uid, l.created_user_uid, CASE WHEN $4::boolean THEN $5::json ELSE l.properties END, $3, l.request, l.pg_role, l.format, l.source_name, l.table_uid,
                CASE WHEN $6::boolean THEN $7 ELSE l.file_name END,
                CASE WHEN $8::boolean THEN $9::bigint ELSE l.file_size END,
                CASE WHEN $10::boolean THEN $11::bigint ELSE l.row_count END,
                CASE WHEN $12::boolean THEN $13::json ELSE l.error END,
                CASE WHEN $14::boolean THEN clock_timestamp() ELSE l.started_at END,
                CASE WHEN $15::boolean THEN clock_timestamp() ELSE l.finished_at END
            FROM latest l
            WHERE l.status = ANY($2::text[]) AND l.deleted_at IS NULL
            RETURNING uid`, [
            uid, from, to,
            _.has(changes, "properties"), changes.properties ? JSON.stringify(changes.properties) : null,
            _.has(changes, "file_name"), changes.file_name ?? null,
            _.has(changes, "file_size"), changes.file_size ?? null,
            _.has(changes, "row_count"), changes.row_count ?? null,
            _.has(changes, "error"), changes.error ? JSON.stringify(changes.error) : null,
            changes.start === true, changes.finish === true,
        ], client)
        await Query({ text: "COMMIT" }, client)
        return inserted ? await GetExportRow(uid) : null
    } finally {
        // Nothing to do after COMMIT (only a warning).
        await RollbackAndRelease(client)
    }
}

/** When the finished file can no longer be downloaded (finished_at of a succeeded export + data_export.ttl_hours). null for other statuses. */
export const ExportExpiresAt = (row: ExportRow): Date | null =>
    row.status === "succeeded" && row.finished_at
        ? new Date(new Date(row.finished_at).getTime() + GetDataExportConfig().ttl_hours * 60 * 60 * 1000)
        : null

/** To the API response shape (bigint arrives as a string, so it is converted to a number; times are ISO strings). */
export const ToExportRecord = (row: ExportRow, progress: DataExportProgress | null): DataExportRecord => {
    const iso = (d: Date | string | null) => d === null ? null : new Date(d).toISOString()
    return {
        uid: row.uid,
        status: row.status,
        request: row.request,
        source_name: row.source_name,
        format: row.format,
        file_name: row.file_name,
        file_size: row.file_size === null ? null : Number(row.file_size),
        row_count: row.row_count === null ? null : Number(row.row_count),
        warnings: row.status === "succeeded" ? row.properties?.warnings ?? null : null,
        error: row.error,
        created_at: iso(row.created_at)!,
        updated_at: iso(row.updated_at)!,
        started_at: iso(row.started_at),
        finished_at: iso(row.finished_at),
        expires_at: iso(ExportExpiresAt(row)),
        progress: row.status === "running" ? progress : null,
    }
}
