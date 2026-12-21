import { SanitizeImportOriginUrl } from "kazamap-shared/helpers/error_redact"
import type { ErrorReportImport, ErrorReportImportInput, ErrorReportImportOrigin } from "kazamap-shared/types/error_report"
import { IMPORT_RASTER_FORMATS, IMPORT_TABLE_FORMATS, type ImportPlan } from "kazamap-shared/types/import"
import { IsUid } from "kazamap-shared/uid"
import { RecordErrorReport, ServerErrorEnv, BuildVersion } from "@src/manager/error_report"
import { GetImportRow, type ImportRow } from "@src/manager/ingest/store"

// Error reports for failed imports: builds the report from an imports row and stores it in the local report records.
//
// SECURITY (privacy, authorization):
// - Recorded only when the user presses "send to developers" on a failed import card (POST /error_reports with import_uid). Workers never record.
//   Failures caused by the data itself are not recorded.
// - The body is built by the api from the imports row; values from the web UI are not trusted. Only the user's own imports (same created_user_uid;
//   others get 403). An admin may also record other people's failed imports, because admins see every import in the list and admin actions are not
//   restricted. Only failed imports (status failed). User tables are never read (only the reason, message and Plan stored in imports).
// - From the Plan only the shape is taken (kind, format, input type, table shape, column count and types, how geometry is built, SRID, whether
//   there is a transform, number of inputs). File names, column names, values, table names and schema names are never included.
//   Scenarios send { custom: true } instead of id/version until signing exists; pack reader formats are reported as "custom".
// - The redacted message is made by turning unquoted names in import messages (right after COPY context, column, schema, ...) into a redaction
//   mark in the api, then running the usual redaction.
// - The origin URL (SanitizeImportOriginUrl: https/http only, query and fragment dropped, IPs, credentials, ports and intranet-like hosts discarded)
//   and the unredacted message (raw_message) are kept in the record, and stay in the payload only when the user ticks them (with_origin and
//   with_raw_message in PreviewErrorReport). The redacted message (message) goes through the usual redaction as before.
// - One local record per import (the import uid is mixed into the fingerprint). Grouping failures with the same reason and format would send the
//   first person's message and origin as another person's report. Pressing twice for the same import only increments the count.

/**
 * Redacts user identifiers in an import failure message (used for the redacted message; not applied to raw_message).
 * The shared redaction (RedactErrorText) redacts quoted text, non-ASCII, paths and hosts, but unquoted ASCII names remain
 * (PG COPY context "COPY jumin, line 3, column population:", DuckDB "source column pop", "permission denied for schema sales").
 * Import messages are mostly user table, column and schema names, so the single word right after a name-introducing word
 * (COPY, column, schema, table, relation, constraint, index) is replaced with the redaction mark. Applying it repeatedly gives the same result.
 */
const IMPORT_IDENT_RE = /\b(COPY|columns?|schema|table|relation|constraint|index)\s+(?!‹)([A-Za-z_][\w$.]*)/g
export const RedactImportMessage = (message: string): string => message.replace(IMPORT_IDENT_RE, (_m, word: string, ident: string) =>
    // English words such as "the table has:" or "column type" are not names
    /^(has|is|was|does|not|in|of|to|for|with|and|or|type|types|name|names|count|line)$/i.test(ident) ? `${word} ${ident}` : `${word} ‹t›`)

/** Source (ErrorReportSource) and kind of import error reports. */
export const IMPORT_ERROR_REPORT_SOURCE = "import"
export const IMPORT_ERROR_REPORT_KIND = "IngestError"

/** Format: core formats (IMPORT_TABLE_FORMATS, IMPORT_RASTER_FORMATS) as is; pack readers (e.g. jp.fgd) are reported as "custom". */
const formatOf = (plan: ImportPlan): string | undefined => {
    if (plan.kind === "split" || plan.kind === "create") { return undefined }
    const core: readonly string[] = plan.kind === "raster" ? IMPORT_RASTER_FORMATS : IMPORT_TABLE_FORMATS
    return core.includes(plan.format) ? plan.format : "custom"
}

/** Input type (source.type of the Plan; split is an existing table, create is none). */
const inputOf = (plan: ImportPlan): ErrorReportImportInput => plan.source.type

/** Number of inputs (when several files or layers in a zip are read together). */
const inputsOf = (plan: ImportPlan): number | undefined => {
    if (plan.kind === "split" || plan.kind === "create") { return undefined }
    const n = plan.source.type === "scenario" ? 0 : (plan.source.entries ?? plan.source.layers)?.length ?? 0
    return n > 1 ? n : undefined
}

/** How geometry is built and the SRID (tables: geometry type and srid; rasters: srid). */
const geometryOf = (plan: ImportPlan): { geometry?: string, srid?: number } => {
    if (plan.kind === "raster") { return { srid: plan.srid ?? undefined } }
    if (plan.kind === "split") { return {} }
    // Creating an empty table: whether there is a geometry column (none or column) and its SRID
    if (plan.kind === "create") { return plan.geometry.type === "column" ? { geometry: "column", srid: plan.geometry.srid } : { geometry: "none" } }
    const g = plan.geometry
    const srid = "srid" in g && typeof g.srid === "number" ? g.srid : undefined
    return { geometry: g.type, srid }
}

/**
 * Origin. Scenarios are always { custom: true } because official ones cannot be told apart yet (no signing). A URL keeps only host and path
 * (query and signature dropped; intranet-like URLs discarded). Kept in the record; whether it stays in the payload is the user's choice (with_origin, url only).
 */
const originOf = (plan: ImportPlan): ErrorReportImportOrigin | undefined => {
    const origin: ErrorReportImportOrigin = {}
    if ((plan.kind === "table" || plan.kind === "raster") && plan.scenario) { origin.scenario = { custom: true } }
    if (plan.source.type === "url") {
        const url = SanitizeImportOriginUrl(plan.source.url)
        if (url) { origin.url = url }
    }
    return Object.keys(origin).length ? origin : undefined
}

/**
 * Builds the import block of the payload from an imports row (allow-list shape, ErrorReportImport). No names or values are included.
 * SanitizeErrorPayload checks the shape again, so this only copies the shape of the Plan.
 */
export const ImportErrorReportBlockOf = (row: ImportRow): ErrorReportImport => {
    const plan = row.plan
    const error = row.error
    const columns: { type: string | null }[] | undefined = plan.kind === "table" ? plan.columns?.filter(c => c.include !== false) : plan.kind === "create" ? plan.columns : undefined
    const block: ErrorReportImport = {
        reason: error?.reason ?? "internal_error",
        kind: plan.kind,
        format: formatOf(plan),
        input: inputOf(plan),
        table_mode: plan.kind === "table" || plan.kind === "create" ? plan.table_mode : undefined,
        if_exists: plan.kind === "raster" ? plan.table?.target.if_exists : plan.target.if_exists,
        columns: columns?.length,
        column_types: columns?.length ? columns.map(c => c.type ?? "auto") : undefined,
        ...geometryOf(plan),
        transform: plan.kind === "table" && !!plan.transform ? true : undefined,
        dissolve: plan.kind === "table" && !!plan.dissolve ? true : undefined,
        split: plan.kind === "split" || (plan.kind === "table" && !!plan.split) ? true : undefined,
        lookups: plan.kind === "table" && plan.lookups?.length ? plan.lookups.length : undefined,
        inputs: inputsOf(plan),
        sqlstate: error?.sqlstate,
        origin: originOf(plan),
        raw_message: error?.message,
    }
    return Object.fromEntries(Object.entries(block).filter(([, v]) => v !== undefined)) as unknown as ErrorReportImport
}

export type RecordImportErrorReportOutcome =
    | { ok: true, uid: string }
    | { ok: false, reason: "not_found" | "forbidden" | "not_failed" | "invalid" }

/**
 * Records an import failure in the local records (call only when the user presses the button). Only the user's own failed imports (admin and system may record others').
 * not_found: missing or malformed uid / forbidden: someone else's import / not_failed: not failed (succeeded, cancelled, running) / invalid: body could not be built
 */
export const RecordImportErrorReport = async (importUid: unknown, user: { uid: string, role?: string }): Promise<RecordImportErrorReportOutcome> => {
    if (!IsUid(importUid)) { return { ok: false, reason: "not_found" } }
    const row = await GetImportRow(importUid)
    if (!row) { return { ok: false, reason: "not_found" } }
    if (row.created_user_uid !== user.uid && !["admin", "system"].includes(user.role ?? "")) { return { ok: false, reason: "forbidden" } }
    if (row.status !== "failed") { return { ok: false, reason: "not_failed" } }
    const uid = await RecordErrorReport({
        source: IMPORT_ERROR_REPORT_SOURCE,
        version: BuildVersion(),
        kind: IMPORT_ERROR_REPORT_KIND,
        message: row.error?.message === undefined ? undefined : RedactImportMessage(row.error.message),
        stack: [],
        env: await ServerErrorEnv(),
        import: ImportErrorReportBlockOf(row),
    }, user.uid, { distinct: row.uid })
    return uid ? { ok: true, uid } : { ok: false, reason: "invalid" }
}
