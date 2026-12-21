import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import _ from "ansuko"
import { Client, First, Query, RollbackAndRelease, Rows, pgClient } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"
import { ACCESS_ROLES, SqlAccess } from "kazamap-shared/types/queries"
import type { UserRole } from "kazamap-shared/types/auth"
import { ReferenceDefaultTable } from "kazamap-shared/ingest/scenarios"
import { ReferenceOf, References } from "kazamap-shared/plugin/registry"
import type { ReferenceKindDef } from "kazamap-shared/plugin/types"
import {
    IMPORT_FINISHED_STATUSES, ImportError, ImportPlan, ImportProgress, ImportRecord, ImportStatus, ImportSummary, ImportTargetOf,
} from "kazamap-shared/types/import"
import { IsUid } from "kazamap-shared/uid"

// Import job records (kazamap_meta.imports: an immutable log + imports_live), the import config, and temp files.

/** Default upload limit (1 GB) */
export const DEFAULT_MAX_UPLOAD_BYTES = 1024 * 1024 * 1024
const DEFAULT_TEMP_TTL_HOURS = 24
/** Default limit for resumable uploads (tus, 20 GB). Kept separate from the multipart limit */
const DEFAULT_RESUMABLE_MAX_BYTES = 20 * 1024 * 1024 * 1024
/** Default time to keep uploaded files (tus), in hours */
const DEFAULT_RESUMABLE_TTL_HOURS = 24
/** Default number of days to keep import reports */
const DEFAULT_REPORT_TTL_DAYS = 30
/** Default time limit for URL imports, in seconds */
const DEFAULT_URL_TIMEOUT_SEC = 30 * 60
/** Default limit of what the API receives for a URL preview */
const DEFAULT_URL_PREVIEW_MAX_BYTES = 100 * 1024 * 1024
/** Default memory limit for reading (DuckDB in the child process) */
const DEFAULT_MEMORY_LIMIT = "2GB"
/** Default time limit for reading (child process), in seconds */
const DEFAULT_READ_TIMEOUT_SEC = 60 * 60
/** DuckDB memory_limit format (number and unit). Anything else falls back to the default; the value goes into SQL, so its shape is checked */
const MEMORY_LIMIT_RE = /^\d+(\.\d+)?\s*(KB|MB|GB|TB|KiB|MiB|GiB|TiB)$/i

/** Default number of consecutive failures before a schedule is stopped */
const DEFAULT_SYNC_MAX_FAILURES = 3

export const GetImportConfig = () => {
    const config = (GetConfig<AppConfig>("app") || {}).import ?? {}
    const defaultSchema = config.default_schema || "public"
    // Reference data tables. Keys are region pack reference kinds (jp.municipality, ...; the older keys without the pack, such as
    // municipality, are read too). When omitted, the scenario's default name under default_schema. A kind sharing a table (sameTableAs)
    // uses the table of that kind when it has no key of its own
    const entry = (id: string, aliases: string[] = []) => [id, ...aliases].map(k => config.reference?.[k]).find(Boolean)
    const reference = (r: ReferenceKindDef): { schema: string, table: string } => {
        const c = entry(r.id, r.aliases)
        const base = !c && r.sameTableAs ? ReferenceOf(r.sameTableAs) : undefined
        if (base) { return reference(base) }
        return { schema: c?.schema || defaultSchema, table: c?.table || ReferenceDefaultTable(r.id) }
    }
    const maxUploadBytes = _.toNumber(config.max_upload_bytes) || DEFAULT_MAX_UPLOAD_BYTES
    const url = config.url ?? {}
    const list = (v: unknown) => Array.isArray(v) ? v.map(String).map(s => s.trim()).filter(Boolean) : []
    return {
        default_schema: defaultSchema,
        max_upload_bytes: maxUploadBytes,
        temp_ttl_hours: _.toNumber(config.temp_ttl_hours) || DEFAULT_TEMP_TTL_HOURS,
        report_ttl_days: _.toNumber(config.report_ttl_days) || DEFAULT_REPORT_TTL_DAYS,
        concurrency: Math.max(1, _.toNumber(config.concurrency) || 1),
        memory_limit: (() => {
            const v = typeof config.memory_limit === "string" ? config.memory_limit.trim() : ""
            if (v && !MEMORY_LIMIT_RE.test(v)) { console.warn("[Ingest]", `invalid import.memory_limit: ${v} (use ${DEFAULT_MEMORY_LIMIT})`) }
            return v && MEMORY_LIMIT_RE.test(v) ? v : DEFAULT_MEMORY_LIMIT
        })(),
        read_timeout_ms: (_.toNumber(config.read_timeout_sec) || DEFAULT_READ_TIMEOUT_SEC) * 1000,
        reference: Object.fromEntries(References().map(r => [r.id, reference(r)])) as Record<string, { schema: string, table: string }>,
        scenario_fetch: config.scenario_fetch !== false,
        // URL imports. Fetch checks are in safe_fetch.ts (FetchPolicy)
        url: {
            enabled: url.enabled !== false,
            access: url.access && Object.hasOwn(ACCESS_ROLES, url.access) ? url.access : "user" as SqlAccess,
            allow_hosts: list(url.allow_hosts),
            deny_hosts: list(url.deny_hosts),
            allow_private_cidrs: list(url.allow_private_cidrs),
            allow_http: url.allow_http !== false,
            max_bytes: _.toNumber(url.max_bytes) || maxUploadBytes,
            timeout_ms: (_.toNumber(url.timeout_sec) || DEFAULT_URL_TIMEOUT_SEC) * 1000,
            preview_max_bytes: _.toNumber(url.preview_max_bytes) || DEFAULT_URL_PREVIEW_MAX_BYTES,
        },
        // Resumable uploads (tus), manager/ingest/upload.ts
        upload: {
            max_bytes: _.toNumber(config.upload?.max_bytes) || DEFAULT_RESUMABLE_MAX_BYTES,
            ttl_ms: (_.toNumber(config.upload?.ttl_hours) || DEFAULT_RESUMABLE_TTL_HOURS) * 60 * 60 * 1000,
        },
        // Schedules (Sync tables). max_failures 0 never stops a schedule
        sync: {
            enabled: config.sync?.enabled !== false,
            max_failures: Math.max(0, _.isNil(config.sync?.max_failures) ? DEFAULT_SYNC_MAX_FAILURES : _.toNumber(config.sync?.max_failures) || 0),
        },
    }
}

/**
 * Size limit of an imported file (the base of the total unzip limit). URLs: import.url.max_bytes. Uploads: the tus limit
 * (multipart uploads are within max_upload_bytes, so the larger one is enough). Scenarios: max_upload_bytes
 */
export const SourceMaxBytes = (plan: ImportPlan) => {
    const config = GetImportConfig()
    return plan.source.type === "url" ? Math.max(config.max_upload_bytes, config.url.max_bytes)
        : plan.source.type === "upload" ? Math.max(config.max_upload_bytes, config.upload.max_bytes)
            : config.max_upload_bytes
}

/** Whether this role may import from URLs (import.url.enabled and import.url.access) */
export const CanFetchUrl = (role: UserRole | undefined) => {
    const { url } = GetImportConfig()
    return url.enabled && ACCESS_ROLES[url.access].includes(role ?? "guest")
}

// ------------------------------------------------------------------ Temp files

/** Temp root directory (a volume in compose; under the OS temp directory without INGEST_TEMP_DIR) */
export const IngestTempRoot = () => process.env.INGEST_TEMP_DIR || path.join(tmpdir(), "kazamap-ingest")

/** Directory of one import (<root>/<import_id>). SECURITY (paths): import_id must be a UID, so only path-safe characters reach the path */
export const ImportTempDir = (importId: string) => {
    if (!IsUid(importId)) {
        throw new Error(`invalid import id: ${importId}`)
    }
    return path.join(IngestTempRoot(), importId)
}

/** Names of uploaded files (source, source_1, ... plus an extension). Preprocessing outputs such as source.utf8.csv have two extensions and do not match */
const SOURCE_FILE_RE = /^source(?:_(\d+))?(\.[a-z0-9]{1,10})?$/

/**
 * Where an uploaded file is stored. SECURITY (paths): the original file name is never used to build the path; only its extension is kept
 * (DuckDB / GDAL detect formats by extension). index numbers several uploaded files (0 is source, 1 on are source_1, ...)
 */
export const SourceFilePath = (importId: string, filename: string, index = 0) =>
    path.join(ImportTempDir(importId), SourceFileName(filename, index))

/** Name for storing an uploaded file (source, source_1, ... plus only the original extension). Also used in the work directory of assist hints */
export const SourceFileName = (filename: string, index = 0) => {
    const ext = path.extname(filename).toLowerCase()
    return `source${index ? `_${index}` : ""}${/^\.[a-z0-9]{1,10}$/.test(ext) ? ext : ""}`
}

/** Files uploaded to the import's temp directory, in SourceFilePath index order (empty when none) */
export const SourceFilePaths = (importId: string): string[] => {
    let names: string[]
    try {
        names = readdirSync(ImportTempDir(importId))
    } catch {
        return []
    }
    return _.sortBy(names.flatMap(name => {
        const m = SOURCE_FILE_RE.exec(name)
        return m ? [{ name, index: Number(m[1] ?? 0) }] : []
    }), f => f.index).map(f => path.join(ImportTempDir(importId), f.name))
}

export const PrepareImportTempDir = (importId: string) => {
    const dir = ImportTempDir(importId)
    mkdirSync(dir, { recursive: true })
    return dir
}

export const RemoveImportTempDir = (importId: string) => {
    rmSync(ImportTempDir(importId), { recursive: true, force: true })
}

/** Temp directories (import_id and last modified time) */
export const ListImportTempDirs = (): { importId: string, mtimeMs: number }[] => {
    const root = IngestTempRoot()
    let entries: string[]
    try {
        entries = readdirSync(root)
    } catch {
        return []
    }
    return entries.flatMap(name => {
        try {
            const st = statSync(path.join(root, name))
            return st.isDirectory() ? [{ importId: name, mtimeMs: st.mtimeMs }] : []
        } catch {
            return []
        }
    })
}

// ------------------------------------------------------------------ Records

/** One row of imports_live (raw DB shape) */
export interface ImportRow {
    uid: string
    status: ImportStatus
    plan: ImportPlan
    pg_role: string | null
    source_name: string | null
    source_size: string | null
    target_schema: string | null
    target_table: string | null
    table_uid: string | null
    raster_uid: string | null
    schedule_uid: string | null
    /** uid of the schedule run (import_schedule_runs) */
    schedule_run_uid: string | null
    row_count: string | null
    error: ImportError | null
    properties: { summary?: ImportSummary } | null
    created_user_uid: string | null
    created_at: Date
    updated_at: Date
    started_at: Date | null
    finished_at: Date | null
}

const LIVE_COLUMNS = `
    uid, status, plan, pg_role, source_name, source_size, target_schema, target_table, table_uid, raster_uid, schedule_uid, schedule_run_uid, row_count, error, properties,
    created_user_uid, created_at, updated_at, started_at, finished_at`

export const GenerateImportId = async (client?: pgClient): Promise<string> =>
    (await First<{ uid: string }>("SELECT $T{gen_uid}() AS uid", [], client))!.uid

/** Records a new import (queued) */
export const InsertImport = async (values: {
    uid: string
    plan: ImportPlan
    pg_role: string | null
    source_name: string | null
    source_size: number | null
    created_user_uid: string | null
    /** uid of the schedule (Sync tables) when a schedule queued it */
    schedule_uid?: string | null
    /** The schedule run. Imports queued by a schedule always have a run */
    schedule_run_uid?: string | null
}, client?: pgClient): Promise<void> => {
    await Query({
        text: `
            INSERT INTO $T{imports} (uid, created_user_uid, status, plan, pg_role, source_name, source_size, target_schema, target_table, schedule_uid, schedule_run_uid)
            VALUES ($1, $2, 'queued', $3, $4, $5, $6, $7, $8, $9, $10)`,
        values: [
            values.uid, values.created_user_uid, JSON.stringify(values.plan), values.pg_role,
            values.source_name, values.source_size,
            ImportTargetOf(values.plan)?.schema ?? null,
            ImportTargetOf(values.plan)?.table ?? null,
            values.schedule_uid ?? null,
            values.schedule_run_uid ?? null,
        ],
    }, client)
}

/** The latest version (null when none). $1 = uid */
export const GetImportRow = (uid: string, client?: pgClient) =>
    First<ImportRow>(`SELECT ${LIVE_COLUMNS} FROM $T{imports_live} WHERE uid = $1`, [uid], client)

/** A user's imports, newest first */
export const ListImportRows = async (userUid: string | null, limit: number, client?: pgClient) =>
    await Rows<ImportRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{imports_live}
        WHERE created_user_uid IS NOT DISTINCT FROM $1
        ORDER BY created_at DESC, uid
        LIMIT $2`, [userUid, limit], client) ?? []

/**
 * Import history, newest first. schedule: the schedule's uid. table: the tables_info uid of the target table (imports into that uid,
 * plus failures without a uid yet that targeted the same schema and table name). When userUid is not null, only imports that user
 * started and imports of that user's schedules
 */
export const ListImportHistory = async (filter: { schedule?: string, table?: { uid: string, schema: string, name: string } }, userUid: string | null, limit: number, client?: pgClient) =>
    await Rows<ImportRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{imports_live}
        WHERE ($1::text IS NULL OR schedule_uid = $1)
          AND ($2::text IS NULL OR table_uid = $2 OR (table_uid IS NULL AND target_schema = $3 AND target_table = $4))
          AND ($5::text IS NULL OR created_user_uid = $5)
        ORDER BY created_at DESC, uid
        LIMIT $6`, [
        filter.schedule ?? null, filter.table?.uid ?? null, filter.table?.schema ?? null, filter.table?.name ?? null, userUid, limit,
    ], client) ?? []

/** Unfinished imports (cleanup looks for lost jobs) */
export const ListUnfinishedImportRows = async (client?: pgClient) =>
    await Rows<ImportRow>(`
        SELECT ${LIVE_COLUMNS} FROM $T{imports_live}
        WHERE NOT (status = ANY($1::text[]))`, [IMPORT_FINISHED_STATUSES], client) ?? []

export type ImportTransition = Partial<Pick<ImportRow, "table_uid" | "raster_uid" | "error" | "properties">> & {
    row_count?: number | null
    /** Set started_at / finished_at to clock_timestamp() */
    start?: boolean
    finish?: boolean
}

/**
 * Changes the state (adds one new version row). Does nothing and returns null when the current state is not in from.
 * So that transitions of the same import (worker start / finish and cancel by DELETE) do not race, the first row of the uid is
 * locked FOR UPDATE before the latest row is read (imports_live is refreshed at the end of a statement, so the base table is read after the lock)
 */
export const TransitionImport = async (uid: string, from: ImportStatus[], to: ImportStatus, changes: ImportTransition = {}): Promise<ImportRow | null> => {
    const client = await Client(true)
    try {
        await Query({ text: "SELECT id FROM $T{imports} WHERE uid = $1 ORDER BY id LIMIT 1 FOR UPDATE", values: [uid] }, client)
        const inserted = await First<{ uid: string }>(`
            WITH latest AS (
                SELECT * FROM $T{imports} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1
            )
            INSERT INTO $T{imports} (
                uid, created_user_uid, properties, status, plan, pg_role, source_name, source_size, target_schema, target_table,
                table_uid, raster_uid, row_count, error, started_at, finished_at, schedule_uid, schedule_run_uid
            )
            SELECT
                l.uid, l.created_user_uid, CASE WHEN $12::boolean THEN $13::json ELSE l.properties END, $3, l.plan, l.pg_role, l.source_name, l.source_size, l.target_schema, l.target_table,
                CASE WHEN $4::boolean THEN $5 ELSE l.table_uid END,
                CASE WHEN $14::boolean THEN $15 ELSE l.raster_uid END,
                CASE WHEN $6::boolean THEN $7::bigint ELSE l.row_count END,
                CASE WHEN $8::boolean THEN $9::json ELSE l.error END,
                CASE WHEN $10::boolean THEN clock_timestamp() ELSE l.started_at END,
                CASE WHEN $11::boolean THEN clock_timestamp() ELSE l.finished_at END,
                l.schedule_uid, l.schedule_run_uid
            FROM latest l
            WHERE l.status = ANY($2::text[]) AND l.deleted_at IS NULL
            RETURNING uid`, [
            uid, from, to,
            _.has(changes, "table_uid"), changes.table_uid ?? null,
            _.has(changes, "row_count"), changes.row_count ?? null,
            _.has(changes, "error"), changes.error ? JSON.stringify(changes.error) : null,
            changes.start === true, changes.finish === true,
            _.has(changes, "properties"), changes.properties ? JSON.stringify(changes.properties) : null,
            _.has(changes, "raster_uid"), changes.raster_uid ?? null,
        ], client)
        await Query({ text: "COMMIT" }, client)
        return inserted ? await GetImportRow(uid) : null
    } finally {
        // Does nothing when already committed (only a warning)
        await RollbackAndRelease(client)
    }
}

/** To the API response shape (bigint comes as a string and is converted to a number; times are ISO strings) */
export const ToImportRecord = (row: ImportRow, progress: ImportProgress | null): ImportRecord => {
    const iso = (d: Date | string | null) => d === null ? null : new Date(d).toISOString()
    return {
        uid: row.uid,
        status: row.status,
        plan: row.plan,
        source_name: row.source_name,
        source_size: row.source_size === null ? null : Number(row.source_size),
        target_schema: row.target_schema,
        target_table: row.target_table,
        table_uid: row.table_uid,
        raster_uid: row.raster_uid,
        schedule_uid: row.schedule_uid,
        schedule_run_uid: row.schedule_run_uid,
        row_count: row.row_count === null ? null : Number(row.row_count),
        error: row.error,
        summary: row.status === "succeeded" ? row.properties?.summary ?? null : null,
        created_user_uid: row.created_user_uid,
        created_at: iso(row.created_at)!,
        updated_at: iso(row.updated_at)!,
        started_at: iso(row.started_at),
        finished_at: iso(row.finished_at),
        progress: row.status === "running" ? progress : null,
    }
}
