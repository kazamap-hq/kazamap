// Golden test for data export. Setup and helpers are in data_export_setup.ts (which also describes what is covered).
// Ranges that use region masters (such as jp.area in a pack), region lists, and per-region counts are checked in the pack's repository
// (for the Japanese pack, plugins/all_jp/test/golden/data_export_regions.ts).
//
//   cd api && npx tsx test/golden/data_export.ts

import "ansuko/plugins/prototype"
import { existsSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, RunService } from "./common"
import {
    HERE,
    LOGIN_PASSWORD,
    Services,
    Close,
    GetConfig,
    StartDataExport,
    CleanupDataExports,
    CloseDataExportQueue,
    GetDataExportQueue,
    ExportResultPath,
    ExportTempDir,
    GetExportRow,
    RewriteXlsxStylesXml,
    ExportCastExpr,
    SanitizeExportName,
    OpenIngestDuckDB,
    ParseDataExportRequest,
    ReadExportToCsv,
    CountExportRegions,
    ROLES,
    OTHER_USER_UID,
    ADMIN_USER_UID,
    CUSTOM_SRID,
    CUSTOM_SRTEXT,
    CUSTOM_PROJ4,
    MANY_ROWS,
    CLEANUP_SQL,
    SETUP_SQL,
    USER,
    OTHER,
    ADMIN,
    event,
    admin,
    dbConfig,
    appConfig,
    sql,
    result,
    uidOf,
    idOf,
    run,
    failure,
    post,
    waitFinished,
    recordOf,
    exportAndWait,
    table,
    readBack,
    readBack2,
    cancelRunning,
    p3,
    query,
    layer,
    logCount,
    addLayer,
    type Actor,
    WithDataExport,
} from "./data_export_setup"

const GOLDEN_PATH = path.join(HERE, "data_export.golden.json")

await WithDataExport(async ({ audits }) => {

    // ---- 01. Body validation (does not look at the DB) ----
    result["01 body validation"] = {
        "passes (duplicate columns removed)": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP", columns: ["a", "a", "b"], sort: "a", dir: "desc" }, format: "csv", options: { locale: "en" } }),
        "unknown format": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "dgn" }),
        "query": ParseDataExportRequest({ source: { kind: "query", sql: "SELECT 1" }, format: "csv" }),
        "uid shape": ParseDataExportRequest({ source: { kind: "table", table_uid: "../../etc" }, format: "csv" }),
        "empty columns": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP", columns: [] }, format: "csv" }),
        "unknown language": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "xlsx", options: { locale: "fr" } }),
    }
    result["02 helpers"] = {
        "name inside the file": ["pts", "../../etc/passwd", "名前 (1).v2", "", "...", "a".repeat(80)].map(SanitizeExportName),
        "expression per type (xlsx, shp, csv)": ["integer", "bigint", "numeric(10,2)", "numeric(40,2)", "numeric", "boolean", "date", "timestamp without time zone", "timestamp(3) with time zone", "time without time zone", "jsonb", "text[]"]
            .map(t => ({ t, xlsx: ExportCastExpr({ name: "x", headers: ["x"], pgType: t, geometry: false }, '"c1"', "xlsx"), shp: ExportCastExpr({ name: "x", headers: ["x"], pgType: t, geometry: false }, '"c1"', "shp"), csv: ExportCastExpr({ name: "x", headers: ["x"], pgType: t, geometry: false }, '"c1"', "csv") })),
        "rewriting formats in styles.xml": {
            ja: RewriteXlsxStylesXml('<numFmt formatCode="General" numFmtId="164"/><numFmt formatCode="dd/mm/yy" numFmtId="165"/><numFmt formatCode="dd/mm/yyyy\\ hh:mm:ss" numFmtId="166"/>', "ja"),
            en: RewriteXlsxStylesXml('<numFmt formatCode="dd/mm/yy" numFmtId="165"/>', "en"),
            "unknown format (0 changes)": RewriteXlsxStylesXml('<numFmt formatCode="yyyy" numFmtId="165"/>', "ja"),
        },
    }

    // ---- 03. Permissions (the four data_export.access values, grants) ----
    const minimal = { source: table("only_points"), format: "csv" }
    const accessCase = async (access: string) => {
        appConfig.data_export = { access }
        return {
            user: (await post(USER, minimal)).status,
            admin: (await post(ADMIN, minimal)).status,
        }
    }
    const grant = async (granted: boolean) => (await RunService(Services.users.put_index, { path: [TEST_USER_UID, "data_export_grant"], queryString: {}, data: { granted } }, event(ADMIN)) as any).statusCode ?? 200
    result["03 permissions (data_export.access)"] = {
        none: await accessCase("none"),
        admin: await accessCase("admin"),
        user: await accessCase("user"),
        "granted (no grant)": await accessCase("granted"),
        "granted (with grant)": await (async () => {
            const put = await grant(true)
            const r = await accessCase("granted")
            const listed = ((await RunService(Services.users.get_index, { path: [], queryString: {} }, event(ADMIN)) as any).body.rows[0].users as any[])
                .find(u => u.uid === TEST_USER_UID)
            return { put, ...r, "GET /users flags": { data_export_granted: listed?.data_export_granted, export_granted: listed?.export_granted } }
        })(),
        "grant removed": await (async () => ({ put: await grant(false), ...(await accessCase("granted")) }))(),
        "user when the setting is absent": await (async () => {
            delete appConfig.data_export
            return { user: (await post(USER, minimal)).status }
        })(),
    }
    // Drain what the permission checks queued
    for (const row of await sql(`SELECT uid FROM ${SYSTEM_SCHEMA}.exports_live WHERE status IN ('queued', 'running')`)) { await waitFinished(row.uid) }

    // ---- 04. Acceptance checks (with the user's own role) ----
    result["04 intake checks"] = {
        "invisible table -> 404": await post(USER, { source: table("secret_t"), format: "csv" }),
        "uid of a nonexistent table -> 404": await post(USER, { source: { kind: "table", table_uid: "ZZZZ-ZZZZ-ZZZZ-ZZZZ" }, format: "csv" }),
        "nonexistent column named -> 400": await post(USER, { source: table("pts", { columns: ["id", "nope"] }), format: "csv" }),
        "filter on an unknown column -> 400": await post(USER, { source: table("pts", { filter: [{ column: "nope", op: "eq", value: "1" }] }), format: "csv" }),
        "geo format without a geometry column -> 400": await post(USER, { source: table("pts", { columns: ["id", "name"] }), format: "geojson", options: { geometry_column: "name" } }),
        "geo format on a table without geometry -> 400": await post(USER, { source: table("v"), format: "gpkg" }),
        "body shape -> 400": await post(USER, { source: table("pts"), format: "pdf" }),
    }

    // ---- 05. Formats (simple mode) ----
    const formats: Record<string, unknown> = {}
    const csvAll = await exportAndWait(USER, { source: table("pts"), format: "csv" })
    if (!csvAll.uid) { throw new Error(`csv export was not accepted: ${JSON.stringify(csvAll)}`) }
    formats["CSV: all columns, geometry dropped, NULL and empty string, newlines and quoting"] = { ...csvAll.record, file: csvAll.uid && await readBack(csvAll.uid, "csv") }
    const csvFiltered = await exportAndWait(USER, { source: table("pts", { columns: ["name", "id"], filter: [{ column: "code", op: "starts_with", value: "0" }, { column: "name", op: "ne", value: "x'; DROP TABLE golden_x.pts; --" }], sort: "id", dir: "desc" }), format: "csv" })
    formats["CSV: table filter, sort and column order (values are inlined as literals)"] = { ...csvFiltered.record, file: csvFiltered.uid && await readBack(csvFiltered.uid, "csv") }
    const xlsxJa = await exportAndWait(USER, { source: table("pts", { columns: ["id", "name", "code", "d", "ts", "tz", "flag", "num", "big"] }), format: "xlsx" })
    formats["xlsx (ja: default language)"] = { ...xlsxJa.record, file: xlsxJa.uid && await readBack(xlsxJa.uid, "xlsx") }
    const xlsxEn = await exportAndWait(USER, { source: table("pts", { columns: ["id", "d", "ts"] }), format: "xlsx", options: { locale: "en" } })
    formats["xlsx (en)"] = { ...xlsxEn.record, file: xlsxEn.uid && await readBack(xlsxEn.uid, "xlsx") }
    const geojson = await exportAndWait(USER, { source: table("pts", { columns: ["id", "name", "d", "geom2"] }), format: "geojson" })
    formats["GeoJSON: a 6677 column converted to 4326"] = { ...geojson.record, file: geojson.uid && await readBack(geojson.uid, "geojson") }
    const gpkg = await exportAndWait(USER, { source: table("pts"), format: "gpkg", options: { geometry_column: "geom2" } })
    formats["GeoPackage: the chosen geometry column (kept as 6677), other geometry columns dropped"] = { ...gpkg.record, file: gpkg.uid && await readBack(gpkg.uid, "gpkg") }
    const shpMixed = await exportAndWait(USER, { source: table("mixed"), format: "shp" })
    formats["Shapefile: split into points, lines and polygons, GeometryCollection dropped"] = { ...shpMixed.record, file: shpMixed.uid && await readBack(shpMixed.uid, "shp") }
    const shpPoints = await exportAndWait(USER, { source: table("only_points"), format: "shp" })
    formats["Shapefile: not split when there are only points"] = { ...shpPoints.record, file: shpPoints.uid && await readBack(shpPoints.uid, "shp") }
    result["05 formats (simple mode)"] = formats

    // ---- 06. Read with the user's own role ----
    result["06 simple mode: a function inside a VIEW can return to kazamap_app"] = await (async () => {
        const r = await exportAndWait(USER, { source: table("v"), format: "csv" })
        return { ...r.record, file: r.uid && await readBack(r.uid, "csv") }
    })()
    const vWrite = await exportAndWait(USER, { source: table("v_write"), format: "csv" })
    result["07 READ ONLY: an INSERT in a function inside a VIEW fails"] = {
        record: vWrite.record,
        log_rows: (await sql("SELECT count(*)::int AS n FROM golden_x.log"))[0].n,
    }

    // ---- 08. Owner only, download ----
    const own = csvAll.uid!
    const download = async (actor: Actor, uid: string) => {
        const r = await run("get_index", actor, [uid, "file"])
        return r.status === 200
            ? { status: 200, content_type: r.headers?.["content-type"], disposition: r.headers?.["content-disposition"], cache: r.headers?.["cache-control"], bytes: Buffer.byteLength(r.text ?? "") }
            : failure(r)
    }
    result["08 owner only"] = {
        "own GET /exports (newest first)": ((await run("get_index", USER)).body.rows as any[]).map(r => `${idOf(r.uid)} ${r.status} ${r.format}`),
        "another user's GET /exports is empty": ((await run("get_index", OTHER)).body.rows as any[]).length,
        "own download": await download(USER, own),
        "another user's single record, download and cancel -> 404": { get: (await run("get_index", OTHER, [own])).status, file: (await download(OTHER, own)).status, delete: (await run("delete_index", OTHER, [own])).status },
        "404 for another user's records even for admin": { get: (await run("get_index", ADMIN, [own])).status, file: (await download(ADMIN, own)).status },
        "API key (same role as at creation) can see it": { list: ((await run("get_index", { ...USER, isApi: true })).body.rows as any[]).length > 0, get: (await run("get_index", { ...USER, isApi: true }, [own])).status, file: (await download({ ...USER, isApi: true }, own)).status },
        "API key (different role): empty list, single record, download and cancel -> 404": {
            list: ((await run("get_index", { ...USER, isApi: true, pgRole: "golden_x_blind" })).body.rows as any[]).length,
            get: (await run("get_index", { ...USER, isApi: true, pgRole: "golden_x_blind" }, [own])).status,
            file: (await download({ ...USER, isApi: true, pgRole: "golden_x_blind" }, own)).status,
            delete: (await run("delete_index", { ...USER, isApi: true, pgRole: "golden_x_blind" }, [own])).status,
        },
        "cancelling a finished export -> 409": failure(await run("delete_index", USER, [own])),
        "downloading a failed export -> 410": await download(USER, vWrite.uid!),
        "uid with a wrong shape -> 404": (await run("get_index", USER, ["../../etc"])).status,
    }

    // ---- 09. Cancel (simple mode) ----
    result["09 cancel (simple mode, pg_cancel_backend)"] = await (async () => {
        const posted = await post(USER, { source: table("slow"), format: "csv" }) as { uid: string }
        return cancelRunning(USER, posted.uid)
    })()
    // Pauses the queue, not the worker: worker.pause(true) still takes the first job added while the worker is blocked waiting for one
    const pauseQueue = () => GetDataExportQueue().pause()
    const resumeQueue = () => GetDataExportQueue().resume()
    result["10 cancel a queued export"] = await (async () => {
        // A job queued while nothing is running is picked up immediately, so stop the queue before queueing
        await pauseQueue()
        const posted = await post(USER, minimal) as { uid: string }
        const del = await run("delete_index", USER, [posted.uid])
        await resumeQueue()
        return { status: del.status, record: recordOf(del.body.rows[0]) }
    })()
    result["10b export permission removed after intake -> fails in the worker"] = await (async () => {
        await pauseQueue()
        const posted = await post(USER, minimal) as { uid: string }
        const saved = appConfig.data_export
        appConfig.data_export = { access: "admin" }
        await resumeQueue()
        const row = await waitFinished(posted.uid)
        if (saved === undefined) { delete appConfig.data_export } else { appConfig.data_export = saved }
        return { status: row.status, error: row.error }
    })()

    // ---- 11. Strict mode ----
    dbConfig.sql_mode = "strict"
    result["11 strict mode"] = {
        "a function inside a VIEW can only return to the login role (secret is unreadable)": await (async () => {
            const r = await exportAndWait(USER, { source: table("v"), format: "csv" })
            return { ...r.record, file: r.uid && await readBack(r.uid, "csv") }
        })(),
        "table rows (read with the login connection)": await (async () => {
            const r = await exportAndWait(USER, { source: table("pts", { columns: ["id", "code"] }), format: "csv" })
            return { ...r.record, file: r.uid && await readBack(r.uid, "csv") }
        })(),
        "pg_role without connection info -> 403": await post({ ...USER, pgRole: "golden_x_blind" }, minimal),
        "user without a role -> 403 role_required": await post({ ...USER, pgRole: null }, minimal),
        "role connection info removed after intake -> fails in the worker": await (async () => {
            await pauseQueue()
            const posted = await post(USER, minimal) as { uid: string }
            const roles = dbConfig.roles
            dbConfig.roles = {}
            await resumeQueue()
            const row = await waitFinished(posted.uid)
            dbConfig.roles = roles
            return { status: row.status, error: row.error }
        })(),
        "cancel (pg_cancel_backend on the login role connection)": await (async () => {
            const posted = await post(USER, { source: table("slow"), format: "csv" }) as { uid: string }
            return cancelRunning(USER, posted.uid)
        })(),
    }
    dbConfig.sql_mode = "simple"

    // ---- 12. Expiry and cleanup ----
    result["12 expiry and cleanup"] = await (async () => {
        appConfig.data_export = { ttl_hours: 0.0001 }
        await new Promise(res => setTimeout(res, 600))
        const expired = await download(USER, own)
        const cleaned = await CleanupDataExports()
        delete appConfig.data_export
        return {
            "download after expiry -> 410": expired,
            "removed by cleanup": cleaned.removed.includes(own),
            "directory is gone": !existsSync(ExportTempDir(own)),
            "record stays succeeded": (await GetExportRow(own))?.status,
        }
    })()

    // Who, what, how many rows, which format. Values and filter values are not printed
    // The audit log arrives after the record is finished, so wait until the number of exports above (19) is complete (waitFor in common.ts)
    await audits.waitFor(19)
    result["13 audit log"] = audits.take().map(l => ({ ...l, file_size: typeof l.file_size === "number" ? "<number>" : l.file_size }))

    // ---- 14. Formats and options ----
    const phase2 = async (_label: string, data: Record<string, unknown>, encoding?: string) => {
        const r = await exportAndWait(USER, data)
        if (!r.uid) { return r.posted }
        const record = r.record as any
        return { ...record, ...(record.status === "succeeded" ? { file: await readBack2(r.uid, record.format, encoding) } : {}) }
    }
    const p2: Record<string, unknown> = {}
    p2["body validation"] = {
        "coordinates only for tabular formats": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "gpkg", options: { coordinates: "wkt" } }),
        "encoding only for CSV, TSV, Shapefile and MapInfo": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "xlsx", options: { encoding: "cp932" } }),
        "split layout only for FileGDB": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "shp", options: { split_layout: "layers" } }),
        "SRID is a positive integer": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "gpkg", options: { srid: 6677.5 } }),
        "passes": ParseDataExportRequest({ source: { kind: "table", table_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "shp", options: { srid: 6668, header: "display", encoding: "cp932" } }),
    }
    p2["TSV: display-name headings (overlaps get _2), BOM"] = await phase2("tsv", { source: table("names", { columns: ["id", "Name", "name", "very_long_column_name"] }), format: "tsv" })
    p2["CSV (CP932): unrepresentable characters become ? and are counted"] = await phase2("csv", { source: table("names", { columns: ["id", "name", "都道府県名"] }), format: "csv", options: { encoding: "cp932" } }, "shift_jis")
    p2["CSV: column-name headings, latlon coordinates (6677 -> 4326)"] = await phase2("csv", { source: table("names", { columns: ["id", "geom"] }), format: "csv", options: { header: "name", coordinates: "latlon" } })
    p2["CSV: latlon coordinates, rows that are not points are empty"] = await phase2("csv", { source: table("mixed"), format: "csv", options: { coordinates: "latlon" } })
    p2["JSON: geojson coordinates are nested, types are kept"] = await phase2("json", { source: table("pts", { columns: ["id", "name", "d", "tz", "flag", "num", "geom"] }), format: "json", options: { coordinates: "geojson" } })
    p2["Parquet: wkb coordinates (hex)"] = await phase2("parquet", { source: table("pts", { columns: ["id", "ts", "tz", "geom"] }), format: "parquet", options: { coordinates: "wkb" } })
    p2["ODS: wkt coordinates, geometry is empty over the cell limit, text is truncated"] = await phase2("ods", { source: table("long_values"), format: "ods", options: { coordinates: "wkt" } })
    p2["xlsx: numbers over 15 digits become text, cell limit, values that do not fit the type"] = await phase2("xlsx", { source: table("pts", { columns: ["id", "num", "big"] }), format: "xlsx" })
    p2["xlsx: cell limit (wkt coordinates are empty, text is cut at 32,767)"] = await phase2("xlsx", { source: table("long_values"), format: "xlsx", options: { coordinates: "wkt" } })
    p2["xlsx: values Excel cannot represent (BC dates, NaN) become empty and are counted"] = await phase2("xlsx", { source: table("odd"), format: "xlsx" })
    p2["xlsx: sheets are split over the row limit"] = await phase2("xlsx", { source: table("many"), format: "xlsx" })
    p2["GeoJSONSeq (4326)"] = await phase2("geojsonseq", { source: table("names", { columns: ["id", "name", "geom"] }), format: "geojsonseq" })
    p2["FlatGeobuf: coordinate system 6668"] = await phase2("fgb", { source: table("names", { columns: ["id", "geom"] }), format: "fgb", options: { srid: 6668 } })
    p2["GeoParquet: the original coordinate system (6677) goes into the geo crs"] = await phase2("geoparquet", { source: table("names", { columns: ["id", "name", "geom"] }), format: "geoparquet" })
    p2["GeoParquet: a custom SRID gets a warning and no crs"] = await phase2("geoparquet", { source: table("custom_crs"), format: "geoparquet" })
    p2["GeoPackage: from a custom SRID (srtext) to 4326"] = await phase2("gpkg", { source: table("custom_crs"), format: "gpkg", options: { srid: 4326 } })
    p2["KML: longitude, latitude order"] = await phase2("kml", { source: table("names", { columns: ["id", "name", "geom"] }), format: "kml" })
    p2["GML: original coordinate system"] = await phase2("gml", { source: table("names", { columns: ["id", "geom"] }), format: "gml" })
    p2["GPX: points to wpt, lines to trk, others dropped"] = await phase2("gpx", { source: table("mixed"), format: "gpx" })
    for (const format of ["kml", "gpx", "gml"]) {
        p2[`${format}: column names unusable in XML are renamed and reported (no broken XML)`] = await phase2(format, { source: table("xml_names"), format })
    }
    p2["DXF: attributes dropped"] = await phase2("dxf", { source: table("mixed"), format: "dxf" })
    // UTF-8 MapInfo has charset Neutral, so column names use only alphanumerics and _ (a name made only of Japanese becomes column_<number>)
    p2["MapInfo (UTF-8): column names are alphanumerics and _ only"] = await phase2("tab", { source: table("names"), format: "tab", options: { header: "display" } })
    p2["MapInfo (CP932)"] = await (async () => {
        const r = await phase2("tab", { source: table("names"), format: "tab", options: { encoding: "cp932" } }, "shift_jis") as any
        // Older GDAL (the api image has 3.6) also replaces letters such as Japanese in the column names and reports it; newer GDAL keeps them.
        // Undo what was reported, so that the golden is the same with both and a rename that is not reported still shows
        const names = new Map<string, string>((r.warnings?.renamed_columns ?? []).map((c: { from: string, to: string }) => [c.to, c.from]))
        delete r.warnings?.renamed_columns
        for (const layer of Object.values<any>(r.file?.layers ?? {})) {
            layer.rows = layer.rows.map((row: object) => Object.fromEntries(Object.entries(row).map(([k, v]) => [names.get(k) ?? k, v])))
        }
        return r
    })()
    p2["FileGDB: points, lines and polygons as feature classes in one .gdb (default)"] = await phase2("filegdb", { source: table("mixed"), format: "filegdb" })
    p2["FileGDB: points, lines and polygons in one .gdb per type (split_layout = files)"] = await phase2("filegdb", { source: table("mixed"), format: "filegdb", options: { split_layout: "files" } })
    p2["FileGDB: a single .gdb written by DuckDB when there are only points"] = await phase2("filegdb", { source: table("only_points"), format: "filegdb" })
    p2["SpatiaLite"] = await phase2("spatialite", { source: table("names", { columns: ["id", "name", "geom"] }), format: "spatialite" })
    p2["PGDUMP: no DROP TABLE, column names kept as they are"] = await phase2("pgdump", { source: table("names", { columns: ["id", "Name", "都道府県名", "geom"] }), format: "pgdump" })
    p2["Shapefile (UTF-8): column names over 10 bytes are reported as changed"] = await phase2("shp", { source: table("names"), format: "shp" })
    p2["Shapefile (CP932): ogr2ogr, split into points, lines and polygons"] = await phase2("shp", { source: table("mixed"), format: "shp", options: { encoding: "cp932" } }, "shift_jis")
    p2["Shapefile (CP932): counting unrepresentable characters, column names"] = await phase2("shp", { source: table("names"), format: "shp", options: { encoding: "cp932", header: "display" } }, "shift_jis")
    result["14 formats and options"] = p2

    // ---- 15. Query results, layers, ranges ----
    await addLayer("GOLD-XLYR-0000-0001", TEST_USER_UID, "Tokyo points", "table", { table: "pts", filter: [{ column: "id", op: "le", value: "2" }] })
    await addLayer("GOLD-XLYR-0000-0002", OTHER_USER_UID, "Whose role", "query", { query: "SELECT id, current_user::text AS who, geom FROM golden_x.pts WHERE id = 1" })
    await addLayer("GOLD-XLYR-0000-0003", "GOLD-TEST-GONE-0001", "Layer without an owner", "query", { query: "SELECT 1 AS id, NULL::geometry AS geom" })
    await addLayer("GOLD-XLYR-0000-0004", TEST_USER_UID, "Places", "query", { query: "SELECT id, name, geom FROM places", search_path: ["golden_x"] })
    const tokyoBox = { kind: "bbox", boxes: [139.6, 35.6, 139.8, 35.8] }
    const p3r: Record<string, unknown> = {}
    p3r["body validation"] = {
        "query: empty SQL": ParseDataExportRequest({ source: { kind: "query", sql: " " }, format: "csv" }),
        "query: search_path is an array of strings": ParseDataExportRequest({ source: { kind: "query", sql: "select 1", search_path: [1] }, format: "csv" }),
        "layer: uid shape": ParseDataExportRequest({ source: { kind: "layer", layer_uid: "x" }, format: "csv" }),
        "area: box shape": ParseDataExportRequest({ source: { kind: "layer", layer_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "csv", area: { kind: "bbox", boxes: [10, 0, 20] } }),
        "area: a box crossing the antimeridian becomes two": ParseDataExportRequest({ source: { kind: "layer", layer_uid: "ABCD-EFGH-IJKL-MNOP" }, format: "csv", area: { kind: "bbox", boxes: [170, -20, -170, -10] } }),
        "area: duplicate regions removed": ParseDataExportRequest({ source: { kind: "query", sql: "select 1" }, format: "csv", area: { kind: "region", master: "jp.area", regions: [{ level: "pref", code: "13" }, { level: "pref", code: "13" }] } }),
    }
    p3r["query: everything without the screen's row cap, overlapping column names get _2, geography dropped"] = await p3(USER, {
        source: query("SELECT id, name AS a, code AS a, geom::geography AS gg FROM golden_x.pts ORDER BY id"), format: "csv",
    })
    p3r["query: a column whose SRID is fixed by its type (kept as 6677)"] = await p3(USER, { source: query("SELECT id, geom2 FROM golden_x.pts WHERE geom2 IS NOT NULL"), format: "gpkg" })
    p3r["query: expression result (per-row SRID)"] = await p3(USER, { source: query("SELECT id, ST_Transform(geom, 6677) AS g FROM golden_x.pts"), format: "gpkg" })
    p3r["query: mixed SRIDs -> unified to the most common SRID and reported"] = await p3(USER, {
        source: query(`SELECT 1 AS id, 'SRID=4326;POINT(139.7 35.6)'::geometry AS g UNION ALL SELECT 2, 'SRID=4326;POINT(140 36)'::geometry
            UNION ALL SELECT 3, ST_Transform('SRID=4326;POINT(139.7 35.6)'::geometry, 6677) UNION ALL SELECT 4, 'POINT(1 2)'::geometry`), format: "gpkg",
    })
    p3r["query: mixed SRIDs, GeoJSON is all 4326"] = await p3(USER, {
        source: query(`SELECT 1 AS id, 'SRID=4326;POINT(139.7 35.6)'::geometry AS g UNION ALL SELECT 2, ST_Transform('SRID=4326;POINT(140 36)'::geometry, 6677)`), format: "geojson",
    })
    p3r["query: search_path"] = await p3(USER, { source: query("SELECT id, label FROM only_points ORDER BY id", { search_path: ["golden_x"] }), format: "csv" })
    p3r["query: two statements -> 400"] = await post(USER, { source: query("select 1; select 2"), format: "csv" })
    p3r["query: write statement -> 400"] = await post(USER, { source: query("insert into golden_x.log values (1)"), format: "csv" })
    p3r["query: SQL error is a 400 at intake (the PG message for the user's own SQL)"] = await post(USER, { source: query("select no_such_column from golden_x.pts"), format: "csv" })
    p3r["query: unreadable table -> 403"] = await post(USER, { source: query("select * from golden_x.secret_t"), format: "csv" })
    p3r["query: result without geometry in a geo format -> 400"] = await post(USER, { source: query("select 1 AS id"), format: "gpkg" })
    p3r["query: SQL that becomes multiple statements after wrapping is rejected at intake (no write happens)"] = {
        post: await post(USER, { source: query("select 1) as x; commit; insert into golden_x.log values (9); select * from (select 1"), format: "csv" }),
        log: await logCount(),
    }
    p3r["query: same in the worker (reads SQL that skipped intake directly)"] = await (async () => {
        const evil = "select 1) as x; commit; insert into golden_x.log values (9); select * from (select 1"
        const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-evil-"))
        const failed = await ReadExportToCsv({
            request: { source: { kind: "query", sql: evil }, format: "csv" } as any,
            source: { kind: "query", sql: evil, searchPath: null, geometryColumn: null, pgRole: "golden_x_user", layerName: null, layerUid: null },
            area: null, userUid: TEST_USER_UID, csvFile: path.join(dir, "data.csv"), signal: new AbortController().signal,
            cancel: async () => undefined, onBytes: () => undefined,
        }).then(() => null, (e: any) => ({ reason: e.reason, code: String(e.message).slice(0, 5) }))
        return { failed, log: await logCount() }
    })()
    // Even if the setting that changes lexical reading (standard_conforming_strings) is changed inside the SQL, COPY reads with kazamap's value ('x\' stays a string; ; is inside the string)
    p3r["query: still one statement even if standard_conforming_strings changes"] = {
        ...await p3(USER, {
            source: query(String.raw`SELECT id, pg_catalog.set_config('standard_conforming_strings', 'off', true) AS a, 'x\' AS b, '; COMMIT; INSERT INTO golden_x.log VALUES (7); COPY (SELECT 1 FROM (SELECT 1 --' AS c FROM golden_x.pts ORDER BY id`),
            format: "csv",
        }),
        log: await logCount(),
    }
    p3r["query: 403 when sql_access is none"] = await (async () => {
        appConfig.sql_access = "none"
        const r = await post(USER, { source: query("select 1 AS id"), format: "csv" })
        delete appConfig.sql_access
        return r
    })()
    p3r["layer (table): the layer's filter applies, file name is the layer name"] = await p3(USER, { source: layer("GOLD-XLYR-0000-0001"), format: "geojson" })
    p3r["layer (query): another user's layer -> 404"] = await post(USER, { source: layer("GOLD-XLYR-0000-0002"), format: "csv" })
    p3r["layer (query): admin can export other users' layers, read with the owner's role"] = await p3(ADMIN, { source: layer("GOLD-XLYR-0000-0002"), format: "csv" })
    p3r["layer: API key (key role equals layer role)"] = await p3({ ...USER, isApi: true }, { source: layer("GOLD-XLYR-0000-0001"), format: "csv" })
    p3r["layer: API key (key role differs from layer role) -> 403"] = await post({ ...USER, pgRole: "golden_x_blind", isApi: true }, { source: layer("GOLD-XLYR-0000-0001"), format: "csv" })
    p3r["layer: layer without an owner -> 403 role_required"] = await post(ADMIN, { source: layer("GOLD-XLYR-0000-0003"), format: "csv" })
    p3r["area: map box (4326 column)"] = await p3(USER, { source: table("places", { columns: ["id", "name", "geom"] }), area: tokyoBox, format: "csv", options: { coordinates: "latlon" } })
    p3r["area: map box (6677 column; the box is converted to the column's SRID for comparison)"] = await p3(USER, {
        source: table("places", { columns: ["id", "name"] }), area: tokyoBox, format: "csv", options: { geometry_column: "geom6677" },
    })
    p3r["area: boxes crossing the antimeridian (two)"] = await p3(USER, { source: table("places", { columns: ["id", "name"] }), area: { kind: "bbox", boxes: [170, -20, -170, -10] }, format: "csv" })
    p3r["area: query result (per-row SRID)"] = await p3(USER, { source: query("SELECT id, name, ST_Transform(geom, 3857) AS g FROM golden_x.places"), area: tokyoBox, format: "csv" })
    p3r["area: layer"] = await p3(USER, { source: layer("GOLD-XLYR-0000-0004"), area: tokyoBox, format: "csv" })
    // Ranges of region masters (such as jp.area in a pack) are in the pack repository's data_export_regions.ts
    p3r["area: nonexistent master -> 400 invalid_area"] = await post(USER, { source: table("places"), area: { kind: "region", master: "xx.none", regions: [{ level: "a", code: "1" }] }, format: "csv" })
    p3r["area: table without a geometry column -> 400 no_geometry"] = await post(USER, { source: table("odd"), area: tokyoBox, format: "csv" })
    // Strict mode: query results are read with the login connection (current_user is the login role)
    dbConfig.sql_mode = "strict"
    p3r["strict mode: query result (login connection)"] = await p3(USER, { source: query("SELECT current_user::text AS who, id FROM golden_x.pts ORDER BY id"), format: "csv" })
    p3r["strict mode: layer (login connection of the owner's role)"] = await p3(ADMIN, { source: layer("GOLD-XLYR-0000-0002"), format: "csv" })
    dbConfig.sql_mode = "simple"
    const shown = (l: Record<string, unknown>) => l.source_kind !== "table" || !!l.area
    await audits.waitFor(17, shown)
    p3r["audit log (SQL and regions are not recorded)"] = audits.take().filter(shown).map(l => ({ ...l, file_size: typeof l.file_size === "number" ? "<number>" : l.file_size }))
    result["15 query results, layers and areas"] = p3r

    // ---- 16. Screen endpoints: canDataExport in /auth/me, and the list of regions for a range (GET /exports/regions) ----
    const canDataExportOf = async (actor: Actor) =>
        ((await RunService(Services.auth.get_me, { path: [], queryString: {} }, event(actor))) as any).body?.rows?.[0]?.canDataExport ?? null
    const regionsOf = async (actor: Actor, routePath: string[]) => {
        const r = await run("get_index", actor, ["regions", ...routePath])
        return r.status === 200 ? r.body.rows as any[] : failure(r)
    }
    const p4r: Record<string, unknown> = {}
    p4r["/auth/me canDataExport (user when the setting is absent)"] = { user: await canDataExportOf(USER), admin: await canDataExportOf(ADMIN) }
    p4r["master list (id and levels)"] = ((await regionsOf(USER, [])) as any[]).map(m => `${m.id}: ${m.levels.map((l: any) => l.id).join(", ")}`)
    p4r["nonexistent master -> 404"] = { master: await regionsOf(USER, ["xx.none", "pref"]) }
    appConfig.data_export = { access: "none" }
    p4r["access: none -> me is false, list is 403"] = { me: await canDataExportOf(USER), list: await regionsOf(USER, []) }
    delete appConfig.data_export
    result["16 screen endpoints"] = p4r

    // ---- 17. Regions that have data, and counts, when choosing a region range (POST /exports/regions/:master/:level. The response is an empty line plus the result on the last line) ----
    const countOf = async (actor: Actor, routePath: string[], data: unknown) => {
        const r = await run("post_index", actor, ["regions", ...routePath], data)
        if (r.status !== 200) { return failure(r) }
        const lines = String(r.text ?? "").split("\n").filter(l => l.trim())
        return { contentType: r.headers?.["content-type"], last: lines.length ? JSON.parse(lines[lines.length - 1]) : null }
    }
    // Per-master counts are in the pack repository's data_export_regions.ts
    result["17 regions with data and their counts"] = {
        "nonexistent master -> 404": await countOf(USER, ["xx.none", "pref"], { source: table("places"), phase: "count" }),
    }
})

compareGolden(GOLDEN_PATH, result)
