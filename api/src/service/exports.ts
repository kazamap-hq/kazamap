import { createReadStream, existsSync, statSync } from "node:fs"
import { pipeline } from "node:stream/promises"
import { RequestEvent, RequestParams } from "@src/app"
import { ExpressResponse, ResponseApiError, ResponseData, ResponseJson, ResponseStatusCode } from "@src/manager/api_gateway"
import { HandleResponseRequestParams, HandleResponseServiceDef, ServiceDef } from "@src/router"
import { CanDataExport } from "@src/manager/export_access"
import { PrepareExportArea, PreparedArea } from "@src/manager/data_export/area"
import { DataExportFailure } from "@src/manager/data_export/error"
import { BuildExportSelect, CheckQueryExport, ToDataExportFailure } from "@src/manager/data_export/pg_read"
import { ResolveExportSource, ResolvedExportSource } from "@src/manager/data_export/source"
import { RoleUnchosen } from "@src/manager/role_conn"
import { CountExportRegions } from "@src/manager/data_export/region_counts"
import { CanUseSql } from "@src/manager/query_tx"
import { MasterNotLoadedError, MasterRegionValues } from "@src/manager/ingest/reference"
import { MasterEntries, MasterOf } from "kazamap-shared/plugin/registry"
import { EnqueueDataExport, GetDataExportProgress, RemoveQueuedDataExport, RequestDataExportCancel } from "@src/manager/data_export/queue"
import {
    ExportExpiresAt, ExportResultPath, ExportRow, GenerateExportId, GetExportRow, InsertExport, ListExportRows, RemoveExportTempDir, ToExportRecord,
    TransitionExport,
} from "@src/manager/data_export/store"
import { StartDataExport } from "@src/worker/data_export"
import { WithUserTable } from "./tables"
import { SystemLocale } from "@src/manager/mail_texts"
import { IsUid } from "kazamap-shared/uid"
import {
    DATA_EXPORT_FINISHED_STATUSES, DataExportAccepted, DataExportErrorReason, DataExportFormat, DataExportLocale, DataExportRegionCountResult, DataExportRegionMaster,
    DataExportRequest, ParseDataExportRegionCountRequest, ParseDataExportRequest,
} from "kazamap-shared/types/data_export"

// Data export: accept, status, download and cancel. The work itself runs in the worker (worker/data_export.ts).
//
//   POST   /exports            Body DataExportRequest. Checks the permission (data_export.access) and that the reading role can see
//                              the source and that filters and area are valid, then queues it. 202 { export_id }
//   GET    /exports            The caller's exports (newest first)
//   GET    /exports/:uid       One export
//   GET    /exports/:uid/file  The finished file. 410 expired after the expiry (data_export.ttl_hours) or when it is gone
//   POST   /exports/regions/:master/:level  For the area's region selection: regions with data in the source and their counts
//                              (streamed; see countRegions below)
//   DELETE /exports/:uid       Cancel (queued becomes canceled; running is signaled to the worker, 202)
//   GET    /exports/regions                  Region masters usable to limit the area (the region selection on screen)
//   GET    /exports/regions/:master/:level   Regions of a master level (valid today). Both only for users allowed to export
//
// SECURITY (visibility): records and files belong only to the user who started them (admins see only their own as well).
// Other users' uids return 404 (existence is not revealed). With an API key, only the owner's exports made with the key's role
// (use_role). The file path is a fixed name built from the uid and format (ExportResultPath), never from user text.
// When changing: keep ownRow as the only way to load a record here.

const LIST_LIMIT = 50

/** Interval of blank lines sent while counting regions (avoids idle timeouts in front of the API) */
const KEEP_ALIVE_MS = 15000

const CONTENT_TYPES: Record<DataExportFormat, string> = {
    csv: "text/csv",
    tsv: "text/tab-separated-values",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ods: "application/vnd.oasis.opendocument.spreadsheet",
    parquet: "application/vnd.apache.parquet",
    json: "application/json",
    geojson: "application/geo+json",
    geojsonseq: "application/geo+json-seq",
    shp: "application/zip",
    gpkg: "application/geopackage+sqlite3",
    fgb: "application/octet-stream",
    geoparquet: "application/vnd.apache.parquet",
    kml: "application/vnd.google-earth.kml+xml",
    gml: "application/gml+xml",
    gpx: "application/gpx+xml",
    dxf: "image/vnd.dxf",
    tab: "application/zip",
    filegdb: "application/zip",
    spatialite: "application/vnd.sqlite3",
    pgdump: "application/sql",
}

const STATUS_OF: Partial<Record<DataExportErrorReason, number>> = {
    invalid_request: 400, invalid_column: 400, invalid_filter: 400, invalid_sort: 400, no_columns: 400, no_geometry: 400, invalid_area: 400, query_failed: 400,
    export_forbidden: 403, role_required: 403, role_not_configured: 403, permission_denied: 403,
    table_not_found: 404, layer_not_found: 404, rescan_required: 409, already_finished: 409, not_ready: 409, expired: 410, master_not_loaded: 503,
}

const exportError = (reason: DataExportErrorReason, message?: string): ResponseData =>
    ({ ...ResponseApiError({ position: "EXPORTS", reason, ...(message ? { message } : {}) }), statusCode: STATUS_OF[reason] ?? 500 })

/** Default locale for date formats (default_locale in app.yaml, en_US when unset) */
const defaultLocale = (): DataExportLocale => SystemLocale()

/**
 * SECURITY (API keys): role whose exports an API key request can see (the key's use_role). undefined for sessions (all of the
 * user's own). A key narrowed by use_role must not fetch files the owner made with a broader role.
 */
const keyRoleOf = (event: RequestEvent): string | null | undefined =>
    event.userInfo?.user?.isApi ? event.userInfo.user.pgRole ?? null : undefined

/** The caller's own export (null for others' exports, a different key role, or missing ones) */
const ownRow = async (uid: string | undefined, event: RequestEvent): Promise<ExportRow | null> => {
    const userUid = event.userInfo?.user?.uid
    if (!IsUid(uid) || !userUid) { return null }
    const row = await GetExportRow(uid)
    if (!row || row.created_user_uid?.trim() !== userUid) { return null }
    const keyRole = keyRoleOf(event)
    return keyRole === undefined || row.pg_role === keyRole ? row : null
}

const toRecord = async (row: ExportRow) =>
    ToExportRecord(row, row.status === "running" ? await GetDataExportProgress(row.uid).catch(() => null) : null)

/** Download file name (Content-Disposition): an ASCII fallback and the RFC 5987 UTF-8 name */
const contentDisposition = (name: string) => {
    const safe = name.replace(/[\u0000-\u001f\u007f"\\/]/g, "_")
    const ascii = safe.replace(/[^\x20-\x7e]/g, "_")
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`
}

const ExportsService = () => {

    /**
     * POST /exports - accepts an export (202 { export_id }).
     * SECURITY (authorization): permission (data_export.access and the grant) -> shape validation -> the same query building as the
     * table view (columns, filters, sort) inside WithUserTable with the caller's role (404 when not visible, 403 in strict mode
     * without a role). The worker does the reading and repeats the same checks with the recorded role. Passing here is not the
     * final word; PostgreSQL decides.
     */
    const postExport = async (params: RequestParams, event: RequestEvent): Promise<ResponseData> => {
        if ((params.path ?? []).length) { return ResponseStatusCode(404) }
        const user = event.userInfo?.user
        if (!user?.uid) { return exportError("export_forbidden") }
        if (!await CanDataExport(user)) { return exportError("export_forbidden") }
        const parsed = ParseDataExportRequest(params.data)
        if (!parsed.ok) { return exportError("invalid_request", parsed.message) }
        const request: DataExportRequest = {
            ...parsed.request,
            options: { ...parsed.request.options, locale: parsed.request.options?.locale ?? defaultLocale() },
        }
        // Query results only for users who can use the query tab (sql_access). Layers (query layers too) are not restricted, as on the map
        if (request.source.kind === "query" && !CanUseSql(event)) { return exportError("export_forbidden") }
        let source: ResolvedExportSource
        let area: PreparedArea | null
        try {
            source = await ResolveExportSource(request.source, { uid: user.uid, isAdmin: user.role === "admin", pgRole: user.pgRole ?? null, apiKey: !!user.isApi, roleUnchosen: RoleUnchosen(user.role, user.pgRole, user.pgRoles) })
            area = request.area ? await PrepareExportArea(request.area, source.pgRole) : null
        } catch (e) {
            if (e instanceof DataExportFailure) { return exportError(e.reason, e.reason === "internal_error" ? undefined : e.message !== e.reason ? e.message : undefined) }
            throw e
        }
        let sourceName: string | null = source.layerName
        let tableUid: string | null = null
        if (source.kind === "query") {
            try {
                await CheckQueryExport(source, request, area, user.uid)
            } catch (e) {
                const failure = ToDataExportFailure(e)
                return exportError(failure.reason, failure.reason === "internal_error" || failure.message === failure.reason ? undefined : failure.message)
            }
        } else {
            let failure: DataExportErrorReason | null = null
            const tableSource = source
            // Table layers are checked with the owner's role (same as the worker; WithUserTable reads only uid and pgRole from userInfo)
            const actor = source.layerUid ? { userInfo: { user: { uid: user.uid, pgRole: source.pgRole } } } as unknown as RequestEvent : event
            const checked = await WithUserTable(source.tableUid, actor, "EXPORTS", async (_client, meta) => {
                try {
                    BuildExportSelect(meta, tableSource, request, area)
                    sourceName ??= `${meta.table_schema}.${meta.table_name}`
                    tableUid = tableSource.tableUid
                } catch (e) {
                    failure = ToDataExportFailure(e).reason
                }
                return ResponseJson({})
            })
            if (failure) { return exportError(failure) }
            if (!tableUid) {
                return checked.statusCode === 404 ? exportError("table_not_found") : { ...checked, body: { ...(checked.body as object), position: "EXPORTS" } }
            }
        }
        // Makes sure the worker runs even for the first export after setup (no-op if already started)
        await StartDataExport()
        const exportId = await GenerateExportId()
        await InsertExport({
            uid: exportId,
            request,
            pg_role: user.pgRole ?? null,
            source_name: sourceName,
            table_uid: tableUid,
            ...(user.isApi ? { properties: { api_key: true } } : {}),
            created_user_uid: user.uid,
        })
        // If enqueueing fails, the record remains but cleanup (CleanupDataExports) marks it failed
        await EnqueueDataExport(exportId)
        return { ...ResponseJson({ export_id: exportId } satisfies DataExportAccepted), statusCode: 202 }
    }

    /** POST /exports and /exports/regions/:master/:level (region counting streams, so post_index handles the response) */
    const post_index: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            if (path[0] === "regions") { return countRegions(path.slice(1), params, event) }
            ExpressResponse(params.response, await postExport(params, event))
        },
        { role: "user", readOnly: true, enableSubPath: true, handleResponse: true },
    ]

    /**
     * POST /exports/regions/:master/:level - regions with data and their counts for the area's region selection
     * (body DataExportRegionCountRequest; only when chosen on screen).
     * Permission and source checks are the same as POST /exports. Counting can take time, so after the checks it starts a 200
     * application/x-ndjson stream, sends blank lines while waiting (avoids idle timeouts in front), and writes the result
     * (DataExportRegionCountResult) as the last line. Counting stops when the request is closed (canceled on screen).
     */
    const countRegions = async (path: string[], params: HandleResponseRequestParams, event: RequestEvent) => {
        const res = params.response
        const reply = (data: ResponseData) => ExpressResponse(res, data)
        const user = event.userInfo?.user
        if (!user?.uid || !await CanDataExport(user)) { return reply(exportError("export_forbidden")) }
        const [master, level] = path
        if (path.length !== 2 || !MasterOf(master)?.levels.some(l => l.id === level)) { return reply(ResponseStatusCode(404)) }
        const parsed = ParseDataExportRegionCountRequest(params.data)
        if (!parsed.ok) { return reply(exportError("invalid_request", parsed.message)) }
        const { request } = parsed
        if (request.source.kind === "query" && !CanUseSql(event)) { return reply(exportError("export_forbidden")) }
        let source: ResolvedExportSource
        try {
            source = await ResolveExportSource(request.source, { uid: user.uid, isAdmin: user.role === "admin", pgRole: user.pgRole ?? null, apiKey: !!user.isApi, roleUnchosen: RoleUnchosen(user.role, user.pgRole, user.pgRoles) })
        } catch (e) {
            if (e instanceof DataExportFailure) { return reply(exportError(e.reason, e.reason === "internal_error" ? undefined : e.message !== e.reason ? e.message : undefined)) }
            throw e
        }
        const abort = new AbortController()
        res.on("close", () => abort.abort())
        res.status(200)
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8")
        res.setHeader("Cache-Control", "no-cache, no-transform")
        res.setHeader("X-Accel-Buffering", "no")
        res.flushHeaders()
        const keepAlive = setInterval(() => { if (!res.writableEnded && !res.destroyed) { res.write("\n") } }, KEEP_ALIVE_MS)
        let result: DataExportRegionCountResult
        try {
            const counts = await CountExportRegions(source, {
                master, level, geometryColumn: request.geometry_column, phase: request.phase, userUid: user.uid, signal: abort.signal,
            })
            result = { counts }
        } catch (e) {
            const failure = e instanceof MasterNotLoadedError ? new DataExportFailure("master_not_loaded") : ToDataExportFailure(e, abort.signal, request.source.kind === "query")
            if (failure.reason === "internal_error") { console.error("[EXPORTS]", "region counts", (e as Error)?.message ?? e) }
            const message = failure.reason === "internal_error" || failure.message === failure.reason ? undefined : failure.message
            result = { reason: failure.reason, ...(message ? { message } : {}) }
        } finally {
            clearInterval(keepAlive)
        }
        if (abort.signal.aborted || res.destroyed) { return }
        res.end(`${JSON.stringify(result)}\n`)
    }

    /** GET /exports, /exports/:uid, /exports/:uid/file (the file is streamed, so get_index handles the response) */
    const get_index: HandleResponseServiceDef = [
        async (params: HandleResponseRequestParams, event: RequestEvent) => {
            const [uid, action, ...rest] = params.path ?? []
            if (uid && action === "file" && !rest.length) { return download(uid, params, event) }
            if (uid === "regions") { return ExpressResponse(params.response, await regions(params.path!.slice(1), event)) }
            ExpressResponse(params.response, await getIndex(uid, action, event))
        },
        { role: "user", enableSubPath: true, handleResponse: true },
    ]

    const getIndex = async (uid: string | undefined, action: string | undefined, event: RequestEvent): Promise<ResponseData> => {
        if (action !== undefined) { return ResponseStatusCode(404) }
        if (uid) {
            const row = await ownRow(uid, event)
            return row ? ResponseJson(await toRecord(row)) : ResponseStatusCode(404)
        }
        const userUid = event.userInfo?.user?.uid
        if (!userUid) { return ResponseJson([]) }
        return ResponseJson(await Promise.all((await ListExportRows(userUid, LIST_LIMIT, keyRoleOf(event))).map(toRecord)))
    }

    /**
     * GET /exports/regions and /exports/regions/:master/:level - the area's region selection. Masters are open data from packs
     * (read with the API's connection, not user data), so only the export permission is checked.
     */
    const regions = async (path: string[], event: RequestEvent): Promise<ResponseData> => {
        if (!await CanDataExport(event.userInfo?.user)) { return exportError("export_forbidden") }
        if (!path.length) {
            return ResponseJson(MasterEntries().map(({ def }) => ({
                id: def.id, label: def.label, levels: def.levels.map(l => ({ id: l.id, label: l.label })),
            } satisfies DataExportRegionMaster)))
        }
        if (path.length !== 2) { return ResponseStatusCode(404) }
        try {
            const values = await MasterRegionValues(path[0], path[1])
            return values ? ResponseJson(values) : ResponseStatusCode(404)
        } catch (e) {
            if (e instanceof MasterNotLoadedError) { return exportError("master_not_loaded") }
            throw e
        }
    }

    /** GET /exports/:uid/file - the finished file (owner only; 410 expired after expiry or when gone, 409 when not ready) */
    const download = async (uid: string, params: HandleResponseRequestParams, event: RequestEvent) => {
        const res = params.response
        const row = await ownRow(uid, event)
        if (!row) { return ExpressResponse(res, ResponseStatusCode(404)) }
        if (row.status !== "succeeded") { return ExpressResponse(res, exportError(DATA_EXPORT_FINISHED_STATUSES.includes(row.status) ? "expired" : "not_ready")) }
        const expires = ExportExpiresAt(row)
        const file = ExportResultPath(row.uid, row.format)
        if (!expires || expires.getTime() <= Date.now() || !existsSync(file)) { return ExpressResponse(res, exportError("expired")) }
        res.status(200).set({
            "Content-Type": CONTENT_TYPES[row.format],
            "Content-Length": String(statSync(file).size),
            "Content-Disposition": contentDisposition(row.file_name ?? `export.${row.format}`),
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        })
        try {
            await pipeline(createReadStream(file), res)
        } catch (e) {
            // Interrupted (e.g. the browser closed). The response has already started, so only log
            console.warn("[EXPORTS]", "download interrupted", row.uid, (e as Error)?.message)
            if (!res.writableEnded) { res.end() }
        }
    }

    /**
     * DELETE /exports/:uid - cancel. queued becomes canceled (200). running is signaled to the worker (202; check with GET whether
     * it became canceled). 409 when already finished. A finished file stays until it expires (there is no API to delete it).
     */
    const delete_index: ServiceDef = [
        async (params: RequestParams, event: RequestEvent) => {
            const path = params.path ?? []
            const row = path.length === 1 ? await ownRow(path[0], event) : null
            if (!row) { return ResponseStatusCode(404) }
            if (DATA_EXPORT_FINISHED_STATUSES.includes(row.status)) { return exportError("already_finished") }
            if (row.status === "queued") {
                const canceled = await TransitionExport(row.uid, ["queued"], "canceled", { finish: true, error: { reason: "canceled" } })
                if (canceled) {
                    await RemoveQueuedDataExport(row.uid)
                    RemoveExportTempDir(row.uid)
                    return ResponseJson(await toRecord(canceled))
                }
            }
            await RequestDataExportCancel(row.uid)
            const latest = await GetExportRow(row.uid)
            return { ...ResponseJson(await toRecord(latest ?? row)), statusCode: 202 }
        },
        { role: "user", enableSubPath: true },
    ]

    return { post_index, get_index, delete_index }
}

export default ExportsService
