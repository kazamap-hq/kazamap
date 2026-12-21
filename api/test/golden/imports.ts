// Golden test for data import.
//
// - validating ImportPlan (shared/types/import.ts) and the JSON Schema
// - GET /imports/targets (import destination candidates)
// - accepting POST /imports (multipart, limits, destination check) -> BullMQ -> state transitions
// - DELETE /imports/:id (cancelling queued / running), visibility, temp file cleanup
// - the import itself: reading per format (the PoC sample set plus files built with DuckDB), append tables and REFRESH,
//   privileges at run time, nothing left behind when it fails midway, unzipping, registration in tables_info
//
//   cd api && npm run test:golden
//
// Redis is db 15 of redis-app (localhost:6380), so it does not share a queue with the worker of a dev api.
// Creates and drops schema golden_i. import_id becomes a number in order of appearance and times are reduced to present/absent. uid / id only check the format.

import "ansuko/plugins/prototype"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { Readable } from "node:stream"
import { fileURLToPath } from "node:url"
import { zipSync } from "fflate"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, packGoldenPath, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "imports.golden.json"))
const MAX_UPLOAD_BYTES = 256 * 1024

setupConfig({ import: { max_upload_bytes: MAX_UPLOAD_BYTES, concurrency: 1, default_schema: "golden_i" } })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
const TEMP_ROOT = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ingest-"))
process.env.INGEST_TEMP_DIR = TEMP_ROOT

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { CreateColumnTypeOf, CreateGeometryOf, IMPORT_TIME_ZONE_SUFFIX_RE, ParseImportPlan, ImportPlanJsonSchema } = await import("kazamap-shared/types/import")
const { StartIngest, CleanupIngest, IngestError } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { InsertImport } = await import("@src/manager/ingest/store")
const { CreateTableIngestRunner, SplitTableIngestRunner, TableIngestRunner } = await import("@src/manager/ingest/runner")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { ExtractZip, ReadZipDirectory } = await import("@src/manager/ingest/source")
const { BuildImportDdl } = await import("@src/manager/ingest/write")
const { RasterFootprintSql } = await import("@src/manager/ingest/raster_table")
const { AntimeridianCutRowsPgSql, CutAtAntimeridian, SplitByWorldMesh, SplitInPgSql } = await import("@src/manager/ingest/split")
const { IngestMacrosSql } = await import("kazamap-shared/ingest/duckdb_types")

const WRITER = "golden_writer"
const READER = "golden_reader"
const DBCREATOR = "golden_dbcreator"
const ROLES = [WRITER, READER, DBCREATOR, "golden_owner"]
const OTHER_USER_UID = "GOLD-TEST-USER-0002"
const ADMIN_USER_UID = "GOLD-TEST-ADMN-0001"

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_i CASCADE;
DROP SCHEMA IF EXISTS golden_i_new CASCADE;
DROP SCHEMA IF EXISTS golden_i_rollback CASCADE;
DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${DBCREATOR}') THEN
        EXECUTE format('REVOKE CREATE ON DATABASE %I FROM ${DBCREATOR}', current_database());
    END IF;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_i AUTHORIZATION golden_owner;
GRANT USAGE, CREATE ON SCHEMA golden_i TO ${WRITER}, ${DBCREATOR};
GRANT USAGE ON SCHEMA golden_i TO ${READER};
CREATE TABLE golden_i.exists_t (id int);
CREATE TABLE golden_i.logs_live (id int);
GRANT CREATE ON DATABASE kazamap_golden TO ${DBCREATOR};
-- The import runs on the kazamap_app connection with SET LOCAL ROLE to the effective role (privileges are not inherited)
GRANT ${WRITER}, ${READER}, ${DBCREATOR} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`

type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }
const READER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: READER }
const DBCREATOR_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: DBCREATOR }
const OTHER_USER: User = { uid: OTHER_USER_UID, role: "user", pgRole: WRITER }
const ADMIN_USER: User = { uid: ADMIN_USER_UID, role: "admin", pgRole: null }

// ------------------------------------------------------------------ calls

type Part = { name: string, value?: string, filename?: string, content?: Buffer }

const multipart = (parts: Part[]) => {
    const boundary = "----kazamapgolden" + Math.random().toString(16).slice(2)
    const chunks: Buffer[] = []
    for (const p of parts) {
        const disposition = p.filename !== undefined
            ? `form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: application/octet-stream`
            : `form-data; name="${p.name}"`
        chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: ${disposition}\r\n\r\n`))
        chunks.push(p.content ?? Buffer.from(p.value ?? ""))
        chunks.push(Buffer.from("\r\n"))
    }
    chunks.push(Buffer.from(`--${boundary}--\r\n`))
    const body = Buffer.concat(chunks)
    return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

const call = async (method: string, user: User, routePath: string[] = [], event: Record<string, unknown> = {}) => {
    const def = Services.imports[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data: {}, queryString: {} }, { headers: {}, ...event, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

/** POST /imports (parts become the multipart as they are; contentType is used if given) */
const postRaw = async (user: User, parts: Part[], contentType?: string) => {
    const { body, contentType: ct } = multipart(parts)
    const stream = Readable.from([body])
    return call("post_index", user, [], {
        headers: { "content-type": contentType ?? ct, "content-length": String(body.length) },
        pipe: stream.pipe.bind(stream),
        unpipe: stream.unpipe.bind(stream),
        resume: stream.resume.bind(stream),
    })
}

const csv = Buffer.from("name,lon,lat\nTokyo,139.767,35.681\nOsaka,135.495,34.702\n")

const plan = (patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "table",
    format: "csv",
    source: { type: "upload", filename: "stations.csv" },
    target: { schema: "golden_i", table: "stations" },
    geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
    ...patch,
})

const post = (user: User, p: unknown, file: Buffer | null = csv) =>
    postRaw(user, [
        { name: "plan", value: JSON.stringify(p) },
        ...(file ? [{ name: "file", filename: "stations.csv", content: file }] : []),
    ])

// import_id becomes a number in order of appearance
const ids = new Map<string, string>()
const idName = (uid: string) => {
    if (!ids.has(uid)) { ids.set(uid, `<import:${ids.size + 1}>`) }
    return ids.get(uid)!
}

// uid of tables_info also becomes a number in order of appearance
const tableUids = new Map<string, string>()
const tableUidName = (uid: string | null) => {
    if (uid === null) { return null }
    if (!tableUids.has(uid)) { tableUids.set(uid, `<table:${tableUids.size + 1}>`) }
    return tableUids.get(uid)!
}

const errorOf = (res: { status: number, body: any }) => ({
    status: res.status,
    reason: res.body?.reason ?? null,
    ...(res.body?.message ? { message: res.body.message } : {}),
    ...(res.body?.detail ? { detail: res.body.detail } : {}),
})

const shape = (r: any) => r && {
    ...r,
    uid: idName(r.uid),
    table_uid: tableUidName(r.table_uid),
    summary: r.summary && { ...r.summary, live_uid: tableUidName(r.summary.live_uid) },
    created_at: !!r.created_at,
    updated_at: !!r.updated_at,
    started_at: !!r.started_at,
    finished_at: !!r.finished_at,
}

const get = async (user: User, uid: string) => {
    const res = await call("get_index", user, [uid])
    return res.status === 200 ? res.body.rows[0] : { status: res.status }
}

/** Waits until done (30 seconds at most; 10 seconds can be too short on busy dev machines and CI) */
const settle = async (uid: string) => {
    for (let i = 0; i < 600; i++) {
        const r = await get(WRITER_USER, uid)
        if (["succeeded", "failed", "canceled"].includes(r.status)) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}
const waitFor = async (uid: string, status: string) => {
    for (let i = 0; i < 600; i++) {
        const r = await get(WRITER_USER, uid)
        if (r.status === status) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not become ${status}: ${uid}`)
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

/** Sequence of states written to imports (the immutable log) */
const history = async (uid: string) =>
    (await admin.query(`SELECT status FROM ${SYSTEM_SCHEMA}.imports WHERE uid = $1 ORDER BY created_at, id`, [uid])).rows.map(r => r.status)

const tempExists = (uid: string) => existsSync(path.join(TEMP_ROOT, uid))

// Test runner: fails or waits only for special table names, and hands everything else to the real one (TableIngestRunner)
const runner = async (ctx: any) => {
    const table = ctx.row.plan.target?.table
    if (table === "fail_me") {
        await ctx.progress({ stage: "reading", processed_rows: 1, total_rows: 2 })
        throw new IngestError("unsupported_geometry", "mesh is not implemented")
    }
    if (table === "boom") {
        throw new Error("unexpected")
    }
    if (table === "slow") {
        await ctx.progress({ stage: "reading", processed_rows: 1, total_rows: 2 })
        // wait until cancelled
        await new Promise((_resolve, reject) => {
            ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason), { once: true })
        })
    }
    // After accepting and before running: a table of the same name was created / the schema's CREATE was cancelled
    if (table === "race_exists") {
        await admin.query("CREATE TABLE golden_i.race_exists (id int)")
    }
    if (table === "race_revoke") {
        await admin.query(`REVOKE CREATE ON SCHEMA golden_i FROM ${WRITER}`)
        try {
            return await TableIngestRunner(ctx)
        } finally {
            await admin.query(`GRANT CREATE ON SCHEMA golden_i TO ${WRITER}`)
        }
    }
    return ctx.row.plan.kind === "split" ? SplitTableIngestRunner(ctx) : ctx.row.plan.kind === "create" ? CreateTableIngestRunner(ctx) : TableIngestRunner(ctx)
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })

    // ---- 1. validating ImportPlan ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true, plan: r.plan } : { ok: false, issues: r.issues }
    }
    result["01 validating ImportPlan"] = {
        "minimal (defaults are filled in)": validate(plan()),
        "columns and append": validate(plan({
            table_mode: "append",
            encoding: "Shift_JIS",
            header_rows: 1,
            columns: [
                { source: "name", name: "名称", type: "text" },
                { source: "lon", name: "lon", include: false },
                { source: "lat", name: "lat", type: "double precision" },
            ],
            // keys are the column names after import
            key_columns: ["名称"],
        })),
        // How to write column names when columns is omitted. It cannot be written together with columns.
        "column_case: lower": validate(plan({ column_case: "lower" })),
        "column_case with columns (not_applicable)": validate(plan({ column_case: "lower", columns: [{ source: "name", name: "name" }] })),
        // Multiple inputs (source.entries / source.layers, source_column)
        "entries and source_column": validate(plan({ source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b/b.csv"] }, source_column: true })),
        "entries with entry (not_applicable)": validate(plan({ source: { type: "upload", filename: "a.zip", entry: "a.csv", entries: ["b.csv"] } })),
        "entries with layers (not_applicable)": validate(plan({ source: { type: "upload", filename: "a.zip", entries: ["a.gpkg"], layers: ["x"] } })),
        "input_srids (SRID per input of entries)": validate(plan({
            format: "shapefile", source: { type: "upload", filename: "a.zip", entries: ["a.shp", "b.shp"] }, geometry: { type: "native", input_srids: { "b.shp": 6677 } },
        })),
        "input_srids with an input not in entries (not_applicable)": validate(plan({
            format: "shapefile", source: { type: "upload", filename: "a.zip", entries: ["a.shp", "b.shp"] }, geometry: { type: "native", input_srids: { "c.shp": 6677 } },
        })),
        // Per-input reading (source.input_reads). Names must be in entries / layers; the header row only applies to tabular formats.
        "input_reads (how to read each input of entries)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { encoding: "Shift_JIS", header_rows: 2, exclude_rows: ["total"] } } },
        })),
        "input_reads with an input not in entries (not_applicable)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "c.csv": { encoding: "shift_jis" } } },
        })),
        "input_reads with a Plan of one input (not_applicable)": validate(plan({ source: { type: "upload", filename: "a.csv", input_reads: { "a.csv": { encoding: "shift_jis" } } } })),
        "input_reads header rows for a Shapefile (not_applicable)": validate(plan({
            format: "shapefile", source: { type: "upload", filename: "a.zip", entries: ["a.shp", "b.shp"], input_reads: { "b.shp": { header_rows: 2 } } }, geometry: { type: "native" },
        })),
        "input_reads encoding has the wrong shape (invalid)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { encoding: "shift jis'" } } },
        })),
        // Per-input transform: same shape as the top-level transform and can be combined with source_column (kz_source is added outside the SQL)
        "input_reads transform (together with source_column)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT CODE AS code FROM source" } } } }, source_column: true,
        })),
        "input_reads transform with empty SQL (invalid)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "" } } } },
        })),
        // Re-import with a per-input transform needs columns (the types of the existing table's columns cannot be used to read it)
        "re-import with input_reads transform and no columns (columns_required)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT CODE AS code FROM source" } } } },
            columns: undefined, target: { schema: "golden_i", table: "stations", if_exists: "append" },
        })),
        "duplicate entries (duplicate_source)": validate(plan({ source: { type: "upload", filename: "a.zip", entries: ["a.csv", "a.csv"] } })),
        "source_column alone (not_applicable)": validate(plan({ source_column: true })),
        "source_column with append (not_applicable)": validate(plan({ source: { type: "upload", filename: "a.zip", entries: ["a.csv"] }, source_column: true, table_mode: "append" })),
        "source_column with transform (not_applicable)": validate(plan({
            source: { type: "upload", filename: "a.zip", entries: ["a.csv"] }, source_column: true, transform: { sql: "SELECT * FROM source" },
        })),
        "native (GPKG layer)": validate(plan({ format: "gpkg", source: { type: "upload", filename: "a.gpkg", layer: "roads" }, geometry: { type: "native" } })),
        "none": validate(plan({ geometry: { type: "none" } })),
        "xlsx range": validate(plan({ format: "xlsx", sheet: "Sheet1", range: "A3:D9", header_rows: 1, geometry: { type: "none" } })),
        "URL": validate(plan({ source: { type: "url", url: "https://example.com/a.csv" } })),
        "raster (the destination is only a display name)": validate({ version: 1, kind: "raster", format: "geotiff", source: { type: "upload", filename: "a.tif" }, name: " DEM " }),
        "rejected: raster without a display name": validate({ version: 1, kind: "raster", format: "geotiff", source: { type: "upload", filename: "a.tif" } }),
        "rejected: wrong version": validate(plan({ version: 2 })),
        "column timezone (timestamptz column)": validate(plan({ columns: [{ source: "t", name: "t", type: "timestamptz", timezone: "America/New_York" }] })),
        "rejected: column timezone is not an IANA name": validate(plan({
            columns: [{ source: "t", name: "t", type: "timestamptz", timezone: "Bogus/Zone" }, { source: "u", name: "u", type: "timestamptz", timezone: "x'; DROP" }],
        })),
        "rejected: unknown geometry type": validate(plan({ geometry: { type: "h3" } })),
        "rejected: xy without srid": validate(plan({ geometry: { type: "xy", x: "lon", y: "lat" } })),
        "rejected: column names (empty, 64 bytes, control characters, surrounding spaces)": validate(plan({
            columns: [
                { source: "a", name: "" },
                { source: "b", name: "あ".repeat(22) },
                { source: "c", name: "x\ny" },
                { source: "d", name: " d" },
            ],
        })),
        "rejected: duplicate column names, duplicate source columns, overlap with the geometry column": validate(plan({
            columns: [
                { source: "a", name: "geom" },
                { source: "b", name: "x" },
                { source: "c", name: "x" },
                { source: "c", name: "y" },
                { source: "e", name: "x", include: false },
            ],
        })),
        "rejected: names starting with kz_ are reserved (case-insensitive; geometry column too)": validate(plan({
            table_mode: "append",
            columns: [{ source: "a", name: "kz_created_at" }, { source: "b", name: "KZ_note" }],
            geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "kz_geom" },
        })),
        "id, uid and created_at are allowed (kazamap columns start with kz_)": validate(plan({
            table_mode: "append",
            columns: [{ source: "a", name: "id" }, { source: "b", name: "uid" }, { source: "c", name: "created_at" }],
        })),
        "rejected: append with _live exceeds 63 bytes": validate(plan({ table_mode: "append", target: { schema: "golden_i", table: "t".repeat(60) } })),
        "rejected: sheet and range for csv": validate(plan({ sheet: "Sheet1", range: "A1:B2" })),
        "rejected: shape of range": validate(plan({ format: "xlsx", range: "A0:B2", geometry: { type: "none" } })),
        "rejected: creating a schema starting with pg_": validate(plan({ target: { schema: "pg_x", table: "t", create_schema: true } })),
        "rejected: URL is not http(s)": validate(plan({ source: { type: "url", url: "file:///etc/passwd" } })),
        "rejected: unknown column type": validate(plan({ columns: [{ source: "a", name: "a", type: "money" }] })),
    }
    result["02 JSON Schema of ImportPlan"] = ImportPlanJsonSchema()

    // ---- 3. import destination candidates ----
    const targets = async (user: User) => {
        const res = await call("get_targets", user)
        const t = res.body.rows[0]
        // The verification DB has other schemas too, so only golden_i and public are looked at (existing schemas include kazamap's system schema)
        const seen = (names: string[]) => names.filter((s: string) => ["golden_i", "public", SYSTEM_SCHEMA].includes(s))
        return { ...t, schemas: seen(t.schemas), existing_schemas: seen(t.existing_schemas) }
    }
    result["03 import destination candidates"] = {
        "can CREATE": await targets(WRITER_USER),
        "USAGE only": await targets(READER_USER),
        "also has CREATE on the database": await targets(DBCREATOR_USER),
    }

    // ---- 4. rejecting at acceptance (no job is queued, no temp file is left) ----
    // POST /imports also calls StartIngest (which would start with the default runner), so start it first with the test runner
    await StartIngest(runner)
    const before = (await GetIngestQueue().getJobCounts()).waiting
    result["04 rejections at acceptance"] = {
        "neither multipart nor JSON": errorOf(await postRaw(WRITER_USER, [], "text/plain")),
        // JSON (the web UI's route; the body is read by the router, so it is empty here)
        "no plan in JSON": errorOf(await postRaw(WRITER_USER, [], "application/json")),
        "no plan": errorOf(await postRaw(WRITER_USER, [{ name: "file", filename: "a.csv", content: csv }])),
        "file before plan": errorOf(await postRaw(WRITER_USER, [
            { name: "file", filename: "a.csv", content: csv },
            { name: "plan", value: JSON.stringify(plan()) },
        ])),
        "plan is not JSON": errorOf(await postRaw(WRITER_USER, [{ name: "plan", value: "{" }, { name: "file", filename: "a.csv", content: csv }])),
        "invalid plan (issues)": errorOf(await post(WRITER_USER, plan({ geometry: { type: "xy", x: "lon" } }))),
        "raster without a display name (the raster import itself is in rasters.ts)": errorOf(await post(WRITER_USER, { version: 1, kind: "raster", format: "geotiff", source: { type: "upload", filename: "a.tif" } })),
        // URL import itself is in url_fetch.ts. Here only the URLs rejected at acceptance (private addresses).
        "URL (private address)": errorOf(await post(WRITER_USER, plan({ source: { type: "url", url: "http://10.0.0.1/a.csv" } }), null)),
        "no file": errorOf(await post(WRITER_USER, plan(), null)),
        "no CREATE on the schema (403)": errorOf(await post(READER_USER, plan())),
        "no such schema": errorOf(await post(WRITER_USER, plan({ target: { schema: "golden_nothing", table: "t" } }))),
        "kazamap system schema": errorOf(await post(ADMIN_USER, plan({ target: { schema: SYSTEM_SCHEMA, table: "t" } }))),
        "a table with the same name exists (409)": errorOf(await post(WRITER_USER, plan({ target: { schema: "golden_i", table: "exists_t" } }))),
        "append with an existing <name>_live (409)": errorOf(await post(WRITER_USER, plan({ table_mode: "append", target: { schema: "golden_i", table: "logs" } }))),
        "new schema: no CREATE on the database (403)": errorOf(await post(WRITER_USER, plan({ target: { schema: "golden_i_new", table: "t", create_schema: true } }))),
        "new schema: it already exists (409)": errorOf(await post(DBCREATOR_USER, plan({ target: { schema: "golden_i", table: "t", create_schema: true } }))),
        "over the limit (413)": errorOf(await post(WRITER_USER, plan(), Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x61))),
        "clearly too large by Content-Length (413; rejected before reading)": errorOf(await call("post_index", WRITER_USER, [], {
            headers: { "content-type": "multipart/form-data; boundary=x", "content-length": String(MAX_UPLOAD_BYTES * 1000) },
        })),
        "no job queued": (await GetIngestQueue().getJobCounts()).waiting - before,
        "temp directory is empty": (await import("node:fs")).readdirSync(TEMP_ROOT),
        "no record either": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.imports`)).rows[0].count),
    }

    // ---- 5. accepting -> state transitions ----
    const accepted = await post(WRITER_USER, plan())
    const okId: string = accepted.body.rows[0].import_id
    const okQueued = { status: accepted.status, import_id: idName(okId), "temp file exists": tempExists(okId) }
    const okDone = await settle(okId)
    const newSchema = await post(DBCREATOR_USER, plan({ target: { schema: "golden_i_new", table: "t", create_schema: true } }))
    const newSchemaDone = await settle(newSchema.body.rows[0].import_id)
    const failed = await post(WRITER_USER, plan({ target: { schema: "golden_i", table: "fail_me" } }))
    const failedDone = await settle(failed.body.rows[0].import_id)
    const boom = await post(WRITER_USER, plan({ target: { schema: "golden_i", table: "boom" } }))
    const boomDone = await settle(boom.body.rows[0].import_id)
    result["05 acceptance and state transitions"] = {
        "accepted (202)": okQueued,
        "success": shape(okDone),
        "success: order of history": await history(okId),
        "success: temp file is removed": tempExists(okId),
        "new schema (CREATE on the database)": { status: newSchema.status, result: shape(newSchemaDone) },
        "failure (IngestError)": shape(failedDone),
        "failure: order of history": await history(failed.body.rows[0].import_id),
        "failure (unexpected error)": shape(boomDone),
        "failure: temp file is removed": tempExists(failed.body.rows[0].import_id),
    }

    // ---- 6. cancelling ----
    const slow = await post(WRITER_USER, plan({ target: { schema: "golden_i", table: "slow" } }))
    const slowId: string = slow.body.rows[0].import_id
    const slowRunning = await waitFor(slowId, "running")
    // concurrency is 1, so the next one stays queued
    const waiting = await post(WRITER_USER, plan({ target: { schema: "golden_i", table: "waiting" } }))
    const waitingId: string = waiting.body.rows[0].import_id
    const waitingQueued = await get(WRITER_USER, waitingId)
    const cancelQueued = await call("delete_index", WRITER_USER, [waitingId])
    const cancelOther = await call("delete_index", OTHER_USER, [slowId])
    const cancelRunning = await call("delete_index", WRITER_USER, [slowId])
    const slowDone = await settle(slowId)
    const cancelFinished = await call("delete_index", WRITER_USER, [slowId])
    result["06 cancel"] = {
        "progress of running": shape(slowRunning).progress,
        "queued": shape(waitingQueued).status,
        "cancel of queued (200)": { status: cancelQueued.status, result: shape(cancelQueued.body.rows[0]) },
        "cancel of queued: order of history": await history(waitingId),
        "cancel of queued: the job is removed too": await GetIngestQueue().getJob(waitingId).then(j => j ?? null),
        "cancel of queued: the temp file is removed too": tempExists(waitingId),
        "another user cannot cancel (404)": cancelOther.status,
        "cancel of running (202)": { status: cancelRunning.status, result_status: cancelRunning.body.rows[0].status },
        "cancel of running: result": shape(slowDone),
        "cancel of running: order of history": await history(slowId),
        "a finished one cannot be cancelled (409)": errorOf(cancelFinished),
    }

    // ---- 7. visibility ----
    const list = await call("get_index", WRITER_USER)
    const otherList = await call("get_index", OTHER_USER)
    result["07 visibility"] = {
        "own list (newest first)": list.body.rows.map((r: any) => ({ uid: idName(r.uid), status: r.status, target_table: r.target_table })),
        "another user's list is empty": otherList.body.rows,
        "one item of another user is 404": (await get(OTHER_USER, okId)).status ?? 200,
        "the API admin can see it": (await get(ADMIN_USER, okId)).status,
        "an id of the wrong shape is 404": (await get(WRITER_USER, "../etc/passwd")).status,
        "a missing id is 404": (await get(WRITER_USER, "AAAA-AAAA-AAAA-AAAA")).status,
    }

    // ---- 8. cleanup ----
    // Temp directories with no record (uploads cut off midway), directories of finished imports, lost jobs
    const orphan = "ZZZZ-ZZZZ-ZZZZ-ZZZ1"
    mkdirSync(path.join(TEMP_ROOT, orphan))
    const fresh = "ZZZZ-ZZZZ-ZZZZ-ZZZ2"
    mkdirSync(path.join(TEMP_ROOT, fresh))
    mkdirSync(path.join(TEMP_ROOT, okId))
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(path.join(TEMP_ROOT, orphan), old, old)
    const lostId = "ZZZZ-ZZZZ-ZZZZ-ZZZ3"
    await InsertImport({ uid: lostId, plan: (ParseImportPlan(plan()) as any).plan, pg_role: WRITER, source_name: "x.csv", source_size: 1, created_user_uid: TEST_USER_UID })
    // Pretend it was queued more than 10 minutes ago (yet BullMQ has no job)
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.imports SET created_at = clock_timestamp() - interval '1 hour' WHERE uid = $1`, [lostId])
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.imports_live`)
    const cleaned = await CleanupIngest()
    result["08 cleanup"] = {
        "removed directories": cleaned.removed.map(u => [orphan, fresh].includes(u) ? u : idName(u)).sort(),
        "directories without a record that are less than an hour old are kept": tempExists(fresh),
        "lost job": cleaned.lost,
        "lost job: result": shape(await get(WRITER_USER, lostId)),
    }

    // ================================================================== the import itself
    const FIXTURES = path.join(HERE, "fixtures", "ingest")
    const GEN = mkdtempSync(path.join(tmpdir(), "kazamap-golden-fixtures-"))
    const fixture = (name: string) => readFileSync(path.join(FIXTURES, name))

    // Build files per format with DuckDB (no sandbox; for tests only)
    const { instance: genInstance, connection: duck } = await OpenIngestDuckDB()
    const points = `SELECT * FROM (VALUES ('東京駅', 139.767125, 35.681236, 1), ('大阪駅', 135.495951, 34.702485, 2)) AS t(name, lon, lat, n)`
    const gdal = async (file: string, driver: string, extra = "") => {
        await duck.run(`COPY (SELECT name, n, ST_Point(lon, lat) AS geom FROM (${points})) TO '${path.join(GEN, file)}'
            WITH (FORMAT GDAL, DRIVER '${driver}', SRS 'EPSG:4326'${extra})`)
        return readFileSync(path.join(GEN, file))
    }
    const generated: Record<string, Buffer> = {
        "stations.geojson": await gdal("stations.geojson", "GeoJSON"),
        "stations.gpkg": await gdal("stations.gpkg", "GPKG"),
        "stations.fgb": await gdal("stations.fgb", "FlatGeobuf"),
        // KML is written by hand (DuckDB's GDAL writer treats EPSG:4326 as lat/lon order, which swaps the KML coordinates)
        "stations.kml": Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document><Folder><name>stations</name>
  <Placemark><name>東京駅</name><Point><coordinates>139.767125,35.681236</coordinates></Point></Placemark>
  <Placemark><name>大阪駅</name><Point><coordinates>135.495951,34.702485</coordinates></Point></Placemark>
</Folder></Document></kml>
`),
        "stations.gpx": Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="kazamap-golden" xmlns="http://www.topografix.com/GPX/1/1">
  <wpt lat="35.681236" lon="139.767125"><name>東京駅</name></wpt>
  <wpt lat="34.702485" lon="135.495951"><name>大阪駅</name></wpt>
</gpx>
`),
    }
    mkdirSync(path.join(GEN, "shp"))
    await duck.run(`COPY (SELECT name, n, ST_Point(lon, lat) AS geom FROM (${points})) TO '${path.join(GEN, "shp", "stations.shp")}'
        WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:4326')`)
    // FileGDB: OpenFileGDB needs GEOMETRY_TYPE. .gdb is a directory.
    await duck.run(`COPY (SELECT name, n, ST_Point(lon, lat) AS geom FROM (${points})) TO '${path.join(GEN, "stations.gdb")}'
        WITH (FORMAT GDAL, DRIVER 'OpenFileGDB', SRS 'EPSG:4326', GEOMETRY_TYPE 'POINT', LAYER_NAME 'stations')`)
    // DXF: the GDAL writer needs header.dxf from GDAL_DATA (the bundled DuckDB has none), so a minimal R12 ENTITIES is written by hand
    const dxfPoint = (layer: string, x: number, y: number) => ["0", "POINT", "8", layer, "10", String(x), "20", String(y), "30", "0.0"]
    generated["stations.dxf"] = Buffer.from([
        "0", "SECTION", "2", "ENTITIES",
        ...dxfPoint("tokyo", 139.767125, 35.681236),
        ...dxfPoint("osaka", 135.495951, 34.702485),
        "0", "LINE", "8", "rail", "10", "139.767125", "20", "35.681236", "30", "0.0", "11", "135.495951", "21", "34.702485", "31", "0.0",
        "0", "ENDSEC", "0", "EOF", "",
    ].join("\r\n"))
    await duck.run(`COPY (${points}) TO '${path.join(GEN, "stations.parquet")}' (FORMAT parquet)`)
    await duck.run(`COPY (SELECT name, n, ST_SetCRS(ST_Point(lon, lat), 'EPSG:4326') AS geom FROM (${points})) TO '${path.join(GEN, "stations_geo.parquet")}' (FORMAT parquet)`)
    generated["stations.parquet"] = readFileSync(path.join(GEN, "stations.parquet"))
    generated["stations_geo.parquet"] = readFileSync(path.join(GEN, "stations_geo.parquet"))
    // A date-typed column (if the source value is already a date type, no format is applied)
    await duck.run(`COPY (SELECT * FROM (VALUES (1, DATE '2023-04-01'), (2, DATE '2023-12-31')) t(id, v)) TO '${path.join(GEN, "dates.parquet")}' (FORMAT parquet)`)
    generated["dates.parquet"] = readFileSync(path.join(GEN, "dates.parquet"))
    duck.closeSync()
    genInstance.closeSync()
    const shpFiles = Object.fromEntries((await import("node:fs")).readdirSync(path.join(GEN, "shp")).sort()
        .map(f => [`data/${f}`, new Uint8Array(readFileSync(path.join(GEN, "shp", f)))]))
    generated["stations_shp.zip"] = Buffer.from(zipSync(shpFiles))
    // Windows-1252 Shapefile without .cpg (US WBD; LDID 0x57): in the .dbf of stations above (DuckDB's GDAL does not write .cpg and uses LDID 0x57,
    // so the Japanese station name, which is not in Latin-1, becomes "???"), the first "???" is replaced with "Caf\u00e9" (4 bytes in cp1252)
    {
        const files = Object.fromEntries(Object.entries(shpFiles).filter(([f]) => !f.endsWith(".cpg")).map(([f, b]) => [f.replace("data/", ""), new Uint8Array(b)]))
        const dbf = files["stations.dbf"]
        dbf.set([0x43, 0x61, 0x66, 0xe9], Buffer.from(dbf).indexOf(Buffer.from("???")))
        generated["cafe_cp1252_shp.zip"] = Buffer.from(zipSync(files))
        // A .dbf whose values are ASCII only (still "???"): the contents do not change even if the Plan says Shift_JIS, so it is not reported as converted (National Land Numerical Information A09)
        const ascii = { ...files, "stations.dbf": new Uint8Array(shpFiles["data/stations.dbf"]) }
        generated["ascii_shp.zip"] = Buffer.from(zipSync(ascii))
    }
    const gdbFiles = (await import("node:fs")).readdirSync(path.join(GEN, "stations.gdb")).sort()
        .map(f => [f, new Uint8Array(readFileSync(path.join(GEN, "stations.gdb", f)))] as const)
    const inDir = (dir: string) => Object.fromEntries(gdbFiles.map(([f, b]) => [`${dir}${f}`, b]))
    // A .gdb folder zipped, the contents zipped, and one with two .gdb
    generated["stations_gdb.zip"] = Buffer.from(zipSync({ ...inDir("stations.gdb/"), "readme.txt": new TextEncoder().encode("x") }))
    generated["stations_gdb_flat.zip"] = Buffer.from(zipSync(inDir("")))
    generated["two_gdb.zip"] = Buffer.from(zipSync({ ...inDir("a/first.gdb/"), ...inDir("b/second.gdb/") }))
    // KMZ: doc.kml and images. Also one with two KML files and no doc.kml.
    generated["two_folders.kml"] = Buffer.from(`<?xml version="1.0" encoding="UTF-8"?>
<kml xmlns="http://www.opengis.net/kml/2.2"><Document>
<Folder><name>stations</name><Placemark><name>東京駅</name><Point><coordinates>139.767125,35.681236</coordinates></Point></Placemark></Folder>
<Folder><name>airports</name><Placemark><name>羽田空港</name><Point><coordinates>139.781111,35.553333</coordinates></Point></Placemark></Folder>
</Document></kml>
`)
    const kml = new Uint8Array(generated["stations.kml"])
    generated["stations.kmz"] = Buffer.from(zipSync({ "doc.kml": kml, "files/icon.png": new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }))
    generated["stations_docs.kmz"] = Buffer.from(zipSync({ "doc.kml": new TextEncoder().encode("<kml/>"), "sub/stations.kml": kml, "files/other.kml": kml }))
    generated["two_kml.kmz"] = Buffer.from(zipSync({ "a.kml": kml, "b.kml": kml }))
    // GeoJSON zip: a sample imitating the Fude Polygon shape (a .json per municipality, crs per geometry, UTF-8). One with a single file and one with two.
    const fude = (uuid: string, lon: number, lat: number, cd: string) => new TextEncoder().encode(JSON.stringify({
        type: "FeatureCollection",
        features: [{
            type: "Feature",
            geometry: {
                type: "Polygon", crs: { type: "name", properties: { name: "EPSG:6668" } },
                coordinates: [[[lon, lat], [lon + 0.0001, lat], [lon + 0.0001, lat + 0.0001], [lon, lat + 0.0001], [lon, lat]]],
            },
            properties: { polygon_uuid: uuid, land_type: 200, issue_year: 2026, history: "{\"発生年度\":2025}", local_government_cd: cd },
        }],
    }))
    generated["fude_one.zip"] = Buffer.from(zipSync({ "2026_131105.json": fude("u-1", 139.6653, 35.6144, "131105") }))
    generated["fude_two.zip"] = Buffer.from(zipSync({
        "2026_131105.json": fude("u-1", 139.6653, 35.6144, "131105"),
        "2026_131113.json": fude("u-2", 139.7001, 35.6501, "131113"),
        "readme.txt": new TextEncoder().encode("x"),
    }))
    // Two .shp files with different coordinate systems (a copy where only .prj is JGD2000; the shape of the Global Map Japan zip)
    generated["mixed_crs.zip"] = Buffer.from(zipSync({
        ...shpFiles,
        ...Object.fromEntries(Object.entries(shpFiles).map(([name, data]) => [
            name.replace("data/stations", "jgd/stations2"),
            name.endsWith(".prj")
                ? new TextEncoder().encode('GEOGCS["JGD2000",DATUM["D_JGD_2000",SPHEROID["GRS_1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["Degree",0.017453292519943295]]')
                : data,
        ])),
    }))
    // A .shp with .prj and one without (same contents)
    generated["no_prj.zip"] = Buffer.from(zipSync({
        ...shpFiles,
        ...Object.fromEntries(Object.entries(shpFiles).filter(([name]) => !name.endsWith(".prj")).map(([name, data]) => [name.replace("data/stations", "noprj/stations3"), data])),
    }))
    // A zip with zip slip (../ or absolute paths) and a zip mixing in another .shp
    generated["evil.zip"] = Buffer.from(zipSync({
        ...shpFiles,
        "../evil.txt": new TextEncoder().encode("evil"),
        "/abs.txt": new TextEncoder().encode("abs"),
        "other/other.shp": shpFiles["data/stations.shp"],
    }))

    const text = (s: string) => Buffer.from(s)
    const multiCsvZip = Buffer.from(zipSync({
        "a.csv": new TextEncoder().encode("code,name\n01,Sapporo\n02,Aomori\n"),
        "sub/b.csv": new TextEncoder().encode("code,name,extra\n13,Tokyo,x\n"),
        "readme.txt": new TextEncoder().encode("not a table"),
    }))
    // Two CSVs with 2 header rows (the shape of the e-Stat per-prefecture statistics table: row 1 is item codes, row 2 is item names, the first column is empty; the second has one more item)
    const multiHeaderZip = Buffer.from(zipSync({
        "t31.txt": new TextEncoder().encode("KEY_CODE,NAME,T001,T002\n,,人口総数,男\n31201,鳥取市,188465,91356\n312010010,尚徳町,-,X\n"),
        "t32.txt": new TextEncoder().encode("KEY_CODE,NAME,T001,T002,T003\n,,人口総数,男,女\n32201,松江市,203616,97885,105731\n"),
    }))
    // Two CSVs with different encodings (same columns): utf8.csv is UTF-8, sjis.csv is Shift_JIS (no marker like .cpg)
    const mixedEncodingZip = Buffer.from(zipSync({
        "utf8.csv": new TextEncoder().encode("名称,住所,X,Y\n札幌駅,北海道札幌市北区北六条西四丁目,-1,-2\n"),
        "sjis.csv": new Uint8Array(fixture("tokyo_9kei_sjis.csv")),
    }))
    // Two CSVs with different numbers of header rows: t31.txt has 2 rows (e-Stat shape), one.txt has 1
    const mixedHeaderZip = Buffer.from(zipSync({
        "t31.txt": new TextEncoder().encode("KEY_CODE,NAME,T001,T002\n,,人口総数,男\n31201,鳥取市,188465,91356\n"),
        "one.txt": new TextEncoder().encode("KEY_CODE,NAME,T001_人口総数,T002_男\n32201,松江市,203616,97885\n"),
    }))
    // Two CSVs with different column names: b.csv has upper-case names and the name column is NAME_JA. A per-input transform matches the column names of a.csv.
    const renamedCsvZip = Buffer.from(zipSync({
        "a.csv": new TextEncoder().encode("code,name\n01,Sapporo\n02,Aomori\n"),
        "b.csv": new TextEncoder().encode("CODE,NAME_JA,memo\n13,Tokyo,x\n"),
    }))
    const tablePlan = (table: string, file: string, patch: Record<string, unknown> = {}) => ({
        version: 1,
        kind: "table",
        format: "csv",
        source: { type: "upload", filename: file },
        target: { schema: "golden_i", table },
        geometry: { type: "none" },
        ...patch,
    })
    const UID_RE = /^[1345679ACDEFGHJKLMNPRTVWXZ]{4}(-[1345679ACDEFGHJKLMNPRTVWXZ]{4}){3}$/

    /** Columns and contents of the imported table (uid / id only the format, created_at present/absent, geometry as EWKT) */
    const inspectTable = async (schema: string, table: string, orderBy = "ctid") => {
        const cols = (await admin.query(`
            SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
                   pg_get_expr(d.adbin, d.adrelid) AS default_expr
            FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
            WHERE a.attrelid = format('%I.%I', $1::text, $2::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY a.attnum`, [schema, table])).rows
        if (cols.length === 0) { return null }
        const select = cols.map((c: any) => c.type.startsWith("geometry")
            ? `ST_AsEWKT(${pg.escapeIdentifier(c.name)}) AS ${pg.escapeIdentifier(c.name)}`
            : `${pg.escapeIdentifier(c.name)}::text AS ${pg.escapeIdentifier(c.name)}`)
        const rows = (await admin.query(`SELECT ${select.join(", ")} FROM ${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(table)} ORDER BY ${orderBy}`)).rows
        const owner = (await admin.query(`SELECT pg_get_userbyid(relowner) AS owner, relkind FROM pg_class WHERE oid = format('%I.%I', $1::text, $2::text)::regclass`, [schema, table])).rows[0]
        return {
            owner: owner.owner,
            relkind: owner.relkind,
            columns: cols.map((c: any) => ({
                name: c.name, type: c.type, not_null: c.not_null,
                default: c.default_expr === null ? null : c.default_expr.includes("gen_random_uuid") ? "<uid>" : c.default_expr,
            })),
            rows: rows.map((r: any) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k,
                ["kz_uid", "kz_id"].includes(k) ? (UID_RE.test(String(v)) ? "<uid>" : v)
                    : ["kz_created_at", "kz_updated_at"].includes(k) ? v !== null
                        : v,
            ]))),
        }
    }
    const inspectInfo = async (schema: string, table: string) => {
        const r = (await admin.query(`
            SELECT uid, type, table_type, status, has_live, live_uid, is_writable, primary_columns, geom_columns,
                   (SELECT count(*)::int FROM ${SYSTEM_SCHEMA}.tables_info h WHERE h.uid = l.uid) AS versions
            FROM ${SYSTEM_SCHEMA}.tables_info_live l WHERE table_schema = $1 AND table_name = $2`, [schema, table])).rows[0]
        return r ? { ...r, uid: tableUidName(r.uid), live_uid: tableUidName(r.live_uid) } : null
    }

    /** The contents are a VRT (a format that opens another file) and the name is a .gml file */
    const VRT_DISGUISED = `<OGRVRTDataSource><OGRVRTLayer name="x"><SrcDataSource>nothing.csv</SrcDataSource></OGRVRTLayer></OGRVRTDataSource>`

    /** Runs one import and gathers the result, the table and tables_info */
    const ingest = async (p: Record<string, unknown>, file: Buffer, user: User = WRITER_USER) => {
        if (process.env.GOLDEN_DEBUG) { console.error("[GOLDEN] ingest", (p as any).target.table) }
        const res = await postRaw(user, [
            { name: "plan", value: JSON.stringify(p) },
            { name: "file", filename: (p as any).source.filename, content: file },
        ])
        if (res.status !== 202) { return { accepted: errorOf(res) } }
        const done = await settle(res.body.rows[0].import_id)
        const target = (p as any).target
        const summary = done.summary && { ...done.summary, live_uid: tableUidName(done.summary.live_uid) }
        return {
            status: done.status,
            row_count: done.row_count,
            error: done.error,
            summary,
            table_uid: tableUidName(done.table_uid),
            ...(done.status === "succeeded" ? {
                table: await inspectTable(target.schema, target.table),
                tables_info: await inspectInfo(target.schema, target.table),
            } : {}),
        }
    }

    // ---- 9. per format ----
    const formats: Record<string, unknown> = {
        "CSV (Shift_JIS, XY in plane rectangular zone 9; the minus sign is U+FF0D)": await ingest(tablePlan("sjis_csv", "tokyo_9kei_sjis.csv", {
            encoding: "Shift_JIS",
            geometry: { type: "xy", x: "X", y: "Y", srid: 6677 },
        }), fixture("tokyo_9kei_sjis.csv")),
        // Without encoding, it is detected from the contents (if it cannot be read as UTF-8, the region pack's default is used)
        "CSV (Shift_JIS without encoding -> detected from the contents)": await ingest(tablePlan("sjis_noenc", "tokyo_9kei_sjis.csv"), fixture("tokyo_9kei_sjis.csv")),
        "CSV (no coordinates; code columns: with a type the leading 0 is kept)": await ingest(tablePlan("codes", "codes.csv", {
            columns: [
                { source: "code", name: "code_text", type: "text" },
                { source: "code2", name: "code_inferred" },
                { source: "name", name: "名称" },
                { source: "memo", name: "memo", include: false },
            ],
        }), text("code,code2,name,memo\n01101,01101,札幌市中央区,a\n13101,13101,千代田区,b\n")),
        "CSV (column types: integer, date, boolean, jsonb, bytea, timestamptz)": await ingest(tablePlan("typed", "typed.csv", {
            columns: [
                { source: "i", name: "i", type: "integer" },
                { source: "d", name: "d", type: "date" },
                { source: "b", name: "b", type: "boolean" },
                { source: "j", name: "j", type: "jsonb" },
                { source: "s", name: "s", type: "bytea" },
                { source: "t", name: "t", type: "timestamptz" },
                { source: "n", name: "n", type: "numeric" },
            ],
        }), text('i,d,b,j,s,t,n\n1,2024-01-02,true,"{""a"": 1}",ab,2024-01-02 03:04:05+09,1.50\n,,,,,,\n')),
        // Time zone of timestamptz columns (columns[].timezone): values with no zone written (around DST) and dates are times in the given region;
        // written values (+05:30, Z) are kept. A column without timezone (u) uses the api process's time zone (differs between dev machines and CI,
        // so for values without a zone we only check that they equal the value read in the process time zone). Times are output in UTC.
        "CSV (timestamptz time zones: values without one, with one, date only, timezone omitted)": await (async () => {
            const r = await ingest(tablePlan("typed_tz", "typed_tz.csv", {
                columns: [
                    { source: "raw", name: "raw", type: "text" },
                    { source: "t", name: "t", type: "timestamptz", timezone: "America/New_York" },
                    { source: "u", name: "u", type: "timestamptz" },
                ],
            }), text([
                "raw,t,u",
                ...["2024-01-01 10:00:00", "2024-07-01 10:00:00", "2024-01-01 10:00:00+05:30", "2024-07-01T10:00:00Z", "2024-01-01"].map(v => `${v},${v},${v}`),
                ",,",
                "",
            ].join("\n")))
            if (r.status !== "succeeded") { return r }
            const processTz = Intl.DateTimeFormat().resolvedOptions().timeZone
            const utc = (c: string) => `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') || 'Z'`
            const rows = (await admin.query(`
                SELECT raw, ${utc("t")} AS t,
                       CASE WHEN raw ~ $2 THEN ${utc("u")} END AS u,
                       CASE WHEN raw !~ $2 THEN u = raw::timestamp AT TIME ZONE $1 END AS u_is_process_local
                FROM golden_i.typed_tz ORDER BY ctid`, [processTz, IMPORT_TIME_ZONE_SUFFIX_RE])).rows
            return { status: r.status, row_count: r.row_count, columns: r.table?.columns.filter((c: any) => !c.name.startsWith("kz_")), rows }
        })(),
        // columns omitted with column_case: lower (only letters are lower-cased; Japanese column names stay)
        "CSV (columns omitted, column_case: lower)": await ingest(tablePlan("lower_names", "lower.csv", { column_case: "lower" }), text("Code_A,NAME,名称\nx1,a,あ\n")),
        // Re-import with columns omitted (withExistingTypes): the types of the existing table's columns are looked up by the column name after import (lower-cased; columns starting with kz_ get the src_ prefix).
        // When found, "F" and "001" go into text columns as they are (when not found, CSV inference gives false and 1)
        "CSV (columns omitted, column_case: lower, column starting with kz_)": await ingest(tablePlan("retype_names", "retype.csv", { column_case: "lower" }), text("KZ_Memo,Code\nabc,x1\n")),
        "CSV (append with columns omitted; read with the types of existing columns)": await ingest(tablePlan("retype_names", "retype.csv", {
            column_case: "lower", target: { schema: "golden_i", table: "retype_names", if_exists: "append" },
        }), text("KZ_Memo,Code\nF,001\n")),
        // Append matches columns by name: a different order and columns only in the table (default or NULL) are fine. A column only on the import side gives not_replaceable.
        // If a column only in the table is NOT NULL, PG fails it (a not-null violation is invalid_value)
        "CSV (the base table for append)": await ingest(tablePlan("append_names", "names.csv"), text("a,b,c\n1,x,p\n")),
        "CSV (append: different column order, a column only in the table)": await ingest(tablePlan("append_names", "names.csv", {
            target: { schema: "golden_i", table: "append_names", if_exists: "append" },
        }), text("c,a\nq,2\n")),
        "CSV (append: a column only in the import = not_replaceable)": await ingest(tablePlan("append_names", "names.csv", {
            target: { schema: "golden_i", table: "append_names", if_exists: "append" },
        }), text("a,d\n3,z\n")),
        // Appending an import without geometry to a table with geometry: passes instead of stopping, and reports geometry columns that were not written in the result (sync.missing_geometry_columns)
        "CSV (the base table for append, with geometry)": await ingest(tablePlan("append_geom", "pts.csv", { geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 } }), text("name,lon,lat\nA,139.7,35.6\n")),
        "CSV (append: import without geometry = the geometry column is not written and a notice is returned)": await ingest(tablePlan("append_geom", "names.csv", {
            target: { schema: "golden_i", table: "append_geom", if_exists: "append" },
        }), text("name\nB\n")),
        "CSV (append: a column only in the table is NOT NULL = PG failure = invalid_value)": await (async () => {
            await admin.query("UPDATE golden_i.append_names SET b = '-' WHERE b IS NULL")
            await admin.query("ALTER TABLE golden_i.append_names ALTER COLUMN b SET NOT NULL")
            const r = await ingest(tablePlan("append_names", "names.csv", { target: { schema: "golden_i", table: "append_names", if_exists: "append" } }), text("a\n4\n"))
            // The PG error text contains the COPY row (the generated kz_uid), so it is hidden
            return { ...r, error: r.error && { ...r.error, message: String(r.error.message).replace(/[1345679ACDEFGHJKLMNPRTVWXZ]{4}(-[1345679ACDEFGHJKLMNPRTVWXZ]{4}){3}/g, "<uid>") } }
        })(),
        // Multiple inputs: UNION two CSVs in a zip (columns that do not line up = NULL) and put the input name in kz_source
        "CSV zip (2 entries, columns do not match, source_column)": await ingest(tablePlan("multi_csv", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["a.csv", "sub/b.csv"] }, source_column: true,
        }), multiCsvZip),
        // Replace (re-import; read with the existing table's types, only the columns each file has, as strings). Replacing an ordinary table recreates it,
        // so source_column can be dropped and a table without kz_source works too (columns are matched only when replacing reference data)
        "CSV zip replace (with source_column)": await ingest(tablePlan("multi_csv", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["sub/b.csv", "a.csv"] }, source_column: true, target: { schema: "golden_i", table: "multi_csv", if_exists: "replace" },
        }), multiCsvZip),
        // Append is matched against the existing table's columns. kz_source is a column kazamap adds, so like the table side it is excluded from the compared columns
        "CSV zip append (with source_column, table with kz_source)": await ingest(tablePlan("multi_csv", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["sub/b.csv", "a.csv"] }, source_column: true, target: { schema: "golden_i", table: "multi_csv", if_exists: "append" },
        }), multiCsvZip),
        "CSV zip replace (without source_column = into a table without kz_source)": await ingest(tablePlan("multi_csv", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["a.csv", "sub/b.csv"] }, target: { schema: "golden_i", table: "multi_csv", if_exists: "replace" },
        }), multiCsvZip),
        "CSV zip append (with source_column, table without kz_source = not_replaceable)": await ingest(tablePlan("multi_csv", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["a.csv", "sub/b.csv"] }, source_column: true, target: { schema: "golden_i", table: "multi_csv", if_exists: "append" },
        }), multiCsvZip),
        // Header-building reading (header_rows: 2) with multiple files: column names are built from the header rows per file, then UNIONed
        "CSV zip (2 entries, 2 header rows, source_column)": await ingest(tablePlan("multi_header", "multi_header.zip", {
            source: { type: "upload", filename: "multi_header.zip", entries: ["t31.txt", "t32.txt"] }, source_column: true, header_rows: 2,
        }), multiHeaderZip),
        // Per-file reading of grouped files
        "CSV zip (2 entries, different encodings, no encoding -> detected per file)": await ingest(tablePlan("mixed_enc_detect", "mixed_enc.zip", {
            source: { type: "upload", filename: "mixed_enc.zip", entries: ["utf8.csv", "sjis.csv"] }, source_column: true,
        }), mixedEncodingZip),
        "CSV zip (2 entries, top level UTF-8, one Shift_JIS via input_reads)": await ingest(tablePlan("mixed_enc_reads", "mixed_enc.zip", {
            source: { type: "upload", filename: "mixed_enc.zip", entries: ["utf8.csv", "sjis.csv"], input_reads: { "sjis.csv": { encoding: "shift_jis" } } },
            encoding: "utf-8", source_column: true,
        }), mixedEncodingZip),
        "CSV zip (2 entries, top level UTF-8, no input_reads -> invalid_encoding)": await ingest(tablePlan("mixed_enc_utf8", "mixed_enc.zip", {
            source: { type: "upload", filename: "mixed_enc.zip", entries: ["utf8.csv", "sjis.csv"] }, encoding: "utf-8",
        }), mixedEncodingZip),
        "CSV zip (2 entries, 2 header rows and 1 header row, input_reads)": await ingest(tablePlan("mixed_header", "mixed_header.zip", {
            source: { type: "upload", filename: "mixed_header.zip", entries: ["t31.txt", "one.txt"], input_reads: { "one.txt": { header_rows: 1 } } },
            header_rows: 2, source_column: true,
        }), mixedHeaderZip),
        // Per-input transform (transform of source.input_reads): applied per input before the UNION, then the top-level transform
        "CSV zip (two files with different column names aligned by per-input transforms, source_column)": await ingest(tablePlan("input_tf", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT CODE AS code, NAME_JA AS name FROM source" } } } },
            source_column: true, columns: [{ source: "code", name: "code", type: "text" }, { source: "name", name: "name" }],
        }), renamedCsvZip),
        "CSV zip (per-input transform -> UNION -> top-level transform)": await ingest(tablePlan("input_tf_table", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: {
                "a.csv": { transform: { sql: "SELECT *, 'a' AS via FROM source" } },
                "b.csv": { transform: { sql: "SELECT CODE AS code, NAME_JA AS name, 'b' AS via FROM source" } },
            } },
            transform: { sql: "SELECT via, count(*) AS n FROM source GROUP BY via ORDER BY via" },
        }), renamedCsvZip),
        "CSV zip (per-input transform reads another input or file = invalid_transform)": await ingest(tablePlan("input_tf_bad", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT * FROM read_csv('a.csv')" } } } },
        }), renamedCsvZip),
        "CSV zip (per-input transform uses a table outside its CTE = invalid_transform)": await ingest(tablePlan("input_tf_table_ref", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT * FROM kz_src" } } } },
        }), renamedCsvZip),
        // Error messages carry the input name (which file's SQL it is)
        "CSV zip (wrong column name in a per-input transform = invalid_transform)": await ingest(tablePlan("input_tf_binder", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT nothing FROM source" } } } },
        }), renamedCsvZip),
        "CSV zip (? in a per-input transform = invalid_transform)": await ingest(tablePlan("input_tf_param", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT ? AS x FROM source" } } } },
        }), renamedCsvZip),
        // The same SQL for two inputs: applied per input (not once for all; n is the count per input)
        "CSV zip (the same per-input transform for 2 inputs)": await ingest(tablePlan("input_tf_same", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: {
                "a.csv": { transform: { sql: "SELECT count(*) OVER () AS n FROM source" } },
                "b.csv": { transform: { sql: "SELECT count(*) OVER () AS n FROM source" } },
            } },
            source_column: true,
        }), renamedCsvZip),
        // A per-input transform cannot see or overwrite kz_source (columns kazamap adds are outside the SQL; names starting with kz_ become columns with the src_ prefix)
        "CSV zip (per-input transform makes kz_source = it becomes src_kz_source)": await ingest(tablePlan("input_tf_source", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["a.csv", "b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT CODE AS code, 'x' AS kz_source FROM source" } } } },
            source_column: true,
        }), renamedCsvZip),
        // entries with a single input (the shortcut without a UNION also applies the per-input transform)
        "CSV zip (1 entry, per-input transform)": await ingest(tablePlan("input_tf_one", "renamed.zip", {
            source: { type: "upload", filename: "renamed.zip", entries: ["b.csv"], input_reads: { "b.csv": { transform: { sql: "SELECT CODE AS code FROM source" } } } },
            columns: [{ source: "code", name: "code", type: "text" }],
        }), renamedCsvZip),
        // Also applied to header-building reading (column names are built per file first)
        "CSV zip (2 header rows, per-input transform)": await ingest(tablePlan("input_tf_layout", "multi_header.zip", {
            source: { type: "upload", filename: "multi_header.zip", entries: ["t31.txt", "t32.txt"], input_reads: { "t32.txt": { transform: { sql: "SELECT * EXCLUDE (\"T003_女\") FROM source" } } } },
            header_rows: 2, source_column: true,
        }), multiHeaderZip),
        "an entry not in the zip (entry_not_found)": await ingest(tablePlan("multi_missing", "multi.zip", {
            source: { type: "upload", filename: "multi.zip", entries: ["a.csv", "nothing.csv"] },
        }), multiCsvZip),
        "CSV (values with newline, tab, backslash, empty string, NULL)": await ingest(tablePlan("escapes", "escapes.csv"),
            text('a,b\n"x\ny","t\\\\u\tv"\n"",\n')),
        "CSV (WKT column; a broken WKT gives no geometry)": await ingest(tablePlan("wkt", "wkt.csv", {
            geometry: { type: "wkt", source: "wkt", srid: 4326 },
        }), text('name,wkt\n東京駅,POINT(139.767 35.681)\nbroken,POINT(1\nempty,\n')),
        "CSV (some XY values empty or not numeric)": await ingest(tablePlan("xy_partial", "xy.csv", {
            geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
        }), text("name,lon,lat\nA,139.7,35.6\nB,,35.6\nC,abc,35.6\n")),
        "TSV": await ingest(tablePlan("tsv", "a.tsv", { format: "tsv" }), text("a\tb\n1\tx,y\n")),
        "xlsx (with a title row: range and header row specified)": await ingest(tablePlan("kami", "tokyo_kami.xlsx", {
            format: "xlsx", range: "A3:D9", header_rows: 1,
            geometry: { type: "xy", x: "経度", y: "緯度", srid: 4326 },
        }), fixture("tokyo_kami.xlsx")),
        "xlsx (no range)": await ingest(tablePlan("kami_norange", "tokyo_kami.xlsx", { format: "xlsx" }), fixture("tokyo_kami.xlsx")),
        "Shapefile (zip, Shift_JIS, no .cpg and no .prj -> SRID unknown)": await ingest(tablePlan("shp_sjis", "tokyo_9kei_sjis_noprj.zip", {
            format: "shapefile", encoding: "cp932", geometry: { type: "native" },
        }), fixture("tokyo_9kei_sjis_noprj.zip")),
        "Shapefile (zip, UTF-8, with .prj, inside a folder)": await ingest(tablePlan("shp_utf8", "stations_shp.zip", {
            format: "shapefile", geometry: { type: "native" },
        }), generated["stations_shp.zip"]),
        "Shapefile (no .cpg, LDID 0x57, values in Windows-1252 -> read as Windows-1252)": await ingest(tablePlan("shp_cp1252", "cafe_cp1252_shp.zip", {
            format: "shapefile", geometry: { type: "native" },
        }), generated["cafe_cp1252_shp.zip"]),
        "Shapefile (Plan says Shift_JIS, values and field names are ASCII only -> not reported as converted)": await ingest(tablePlan("shp_ascii", "ascii_shp.zip", {
            format: "shapefile", encoding: "shift_jis", geometry: { type: "native" },
        }), generated["ascii_shp.zip"]),
        "Shapefile (the SRID of the Plan wins over .prj)":await ingest(tablePlan("shp_srid", "stations_shp.zip", {
            format: "shapefile", geometry: { type: "native", srid: 6668, column: "the_geom" },
        }), generated["stations_shp.zip"]),
        "Shapefile (two .shp in the zip -> ambiguous_entry)": await ingest(tablePlan("shp_ambiguous", "evil.zip", {
            format: "shapefile", geometry: { type: "native" },
        }), generated["evil.zip"]),
        "Shapefile (chosen by entry; ../ and absolute paths are not extracted)": await ingest(tablePlan("shp_entry", "evil.zip", {
            format: "shapefile", source: { type: "upload", filename: "evil.zip", entry: "data/stations.shp" }, geometry: { type: "native" },
        }), generated["evil.zip"]),
        "Shapefile (entries: two with different coordinate systems merged -> mixed_crs)": await ingest(tablePlan("shp_mixed_crs", "mixed_crs.zip", {
            format: "shapefile", source: { type: "upload", filename: "mixed_crs.zip", entries: ["data/stations.shp", "jgd/stations2.shp"] }, source_column: true,
            geometry: { type: "native" },
        }), generated["mixed_crs.zip"]),
        "Shapefile (entries: two with different coordinate systems converted to 4326 and merged)": await ingest(tablePlan("shp_mixed_crs_4326", "mixed_crs.zip", {
            format: "shapefile", source: { type: "upload", filename: "mixed_crs.zip", entries: ["jgd/stations2.shp", "data/stations.shp"] }, source_column: true,
            geometry: { type: "native", transform_srid: 4326 },
        }), generated["mixed_crs.zip"]),
        "Shapefile (entries: two with different coordinate systems; the SRID of the Plan wins)": await ingest(tablePlan("shp_mixed_crs_srid", "mixed_crs.zip", {
            format: "shapefile", source: { type: "upload", filename: "mixed_crs.zip", entries: ["data/stations.shp", "jgd/stations2.shp"] }, source_column: true,
            geometry: { type: "native", srid: 6668 },
        }), generated["mixed_crs.zip"]),
        "Shapefile (entries: per-input SRID for the one without .prj; same coordinate system)": await ingest(tablePlan("shp_input_srid", "no_prj.zip", {
            format: "shapefile", source: { type: "upload", filename: "no_prj.zip", entries: ["data/stations.shp", "noprj/stations3.shp"] }, source_column: true,
            geometry: { type: "native", input_srids: { "noprj/stations3.shp": 4326 } },
        }), generated["no_prj.zip"]),
        "Shapefile (entries: per-input SRID 4612 for the one without .prj -> converted to 4326 and merged)": await ingest(tablePlan("shp_input_srid_4326", "no_prj.zip", {
            format: "shapefile", source: { type: "upload", filename: "no_prj.zip", entries: ["noprj/stations3.shp", "data/stations.shp"] }, source_column: true,
            geometry: { type: "native", transform_srid: 4326, input_srids: { "noprj/stations3.shp": 4612 } },
        }), generated["no_prj.zip"]),
        "Shapefile (entries: no SRID for the one without .prj -> mixed_crs)": await ingest(tablePlan("shp_input_srid_none", "no_prj.zip", {
            format: "shapefile", source: { type: "upload", filename: "no_prj.zip", entries: ["data/stations.shp", "noprj/stations3.shp"] },
            geometry: { type: "native" },
        }), generated["no_prj.zip"]),
        "GeoJSON (native; SRID from the file)": await ingest(tablePlan("geojson", "stations.geojson", {
            format: "geojson", geometry: { type: "native" },
        }), generated["stations.geojson"]),
        "GeoJSON (geometry not used)": await ingest(tablePlan("geojson_none", "stations.geojson", { format: "geojson" }), generated["stations.geojson"]),
        "GeoJSON zip (one .json; crs per geometry)": await ingest(tablePlan("geojson_zip", "fude_one.zip", {
            format: "geojson", geometry: { type: "native" },
        }), generated["fude_one.zip"]),
        "GeoJSON zip (two files and no entry -> ambiguous_entry)": await ingest(tablePlan("geojson_zip_ambiguous", "fude_two.zip", {
            format: "geojson", geometry: { type: "native" },
        }), generated["fude_two.zip"]),
        "GeoJSON zip (chosen by entry)": await ingest(tablePlan("geojson_zip_entry", "fude_two.zip", {
            format: "geojson", source: { type: "upload", filename: "fude_two.zip", entry: "2026_131113.json" }, geometry: { type: "native" },
        }), generated["fude_two.zip"]),
        "GeoPackage (layer specified)": await ingest(tablePlan("gpkg", "stations.gpkg", {
            format: "gpkg", source: { type: "upload", filename: "stations.gpkg", layer: "stations" }, geometry: { type: "native" },
        }), generated["stations.gpkg"]),
        "GeoPackage (missing layer)": await ingest(tablePlan("gpkg_nolayer", "stations.gpkg", {
            format: "gpkg", source: { type: "upload", filename: "stations.gpkg", layer: "nothing" }, geometry: { type: "native" },
        }), generated["stations.gpkg"]),
        "FlatGeobuf": await ingest(tablePlan("fgb", "stations.fgb", { format: "flatgeobuf", geometry: { type: "native" } }), generated["stations.fgb"]),
        "KML": await ingest(tablePlan("kml", "stations.kml", { format: "kml", geometry: { type: "native" } }), generated["stations.kml"]),
        // Two layers (Folder) UNIONed with source.layers
        "KML (2 layers, source_column)": await ingest(tablePlan("kml_layers", "two_folders.kml", {
            format: "kml", source: { type: "upload", filename: "two_folders.kml", layers: ["stations", "airports"] }, source_column: true, geometry: { type: "native" },
        }), generated["two_folders.kml"]),
        // GDAL picks the driver from the contents. Only the format's drivers are used to read (GDAL_FORMAT_DRIVERS). SrcDataSource is a file that does not exist (harmless).
        "a VRT named as GML (ST_Read -> read_failed)": await ingest(tablePlan("vrt_as_gml", "a.gml", { format: "gml", geometry: { type: "none" } }), text(VRT_DISGUISED)),
        "a VRT named as GML with a layer (the ST_Read_Meta driver is checked -> read_failed)": await ingest(tablePlan("vrt_as_gml_layer", "a.gml", {
            format: "gml", source: { type: "upload", filename: "a.gml", layer: "x" }, geometry: { type: "none" },
        }), text(VRT_DISGUISED)),
        "GPX (waypoints)": await ingest(tablePlan("gpx", "stations.gpx", {
            format: "gpx", source: { type: "upload", filename: "stations.gpx", layer: "waypoints" }, geometry: { type: "native" },
            columns: [{ source: "name", name: "name" }],
        }), generated["stations.gpx"]),
        "Parquet (XY)": await ingest(tablePlan("parquet", "stations.parquet", {
            format: "parquet", geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
        }), generated["stations.parquet"]),
        "GeoParquet (native)": await ingest(tablePlan("geoparquet", "stations_geo.parquet", {
            format: "geoparquet", geometry: { type: "native" },
        }), generated["stations_geo.parquet"]),
        "JSON (array)": await ingest(tablePlan("json", "a.json", { format: "json" }), text('[{"a": 1, "b": {"c": [1, 2]}}, {"a": 2, "b": null}]')),
        "geometry: mesh (polygons of 3rd-order mesh, 4326)": await ingest(tablePlan("mesh", "m.csv", {
            geometry: { type: "mesh", source: "m" },
        }), text("m\n53394611\n")),
        // code_join is covered by the code_join.ts golden. Without reference data it gives reference_not_found.
        "geometry: code_join (no reference data -> reference_not_found)": await ingest(tablePlan("code_join", "c.csv", {
            geometry: { type: "code_join", source: "c", code: "municipality" },
        }), text("c\n13101\n")),
        // geocode is covered by the geocode.ts golden. Even without reference data (ABR), region masters resolve down to the municipality.
        "geometry: geocode (down to the city even without reference data)": await ingest(tablePlan("geocode", "g.csv", {
            geometry: { type: "geocode", sources: ["g"] },
        }), text("g\n東京都千代田区丸の内1\n")),
        // ---- KMZ, FileGDB, DXF
        "KMZ (doc.kml; images are not extracted)": await ingest(tablePlan("kmz", "stations.kmz", { format: "kmz", geometry: { type: "native" } }), generated["stations.kmz"]),
        "KMZ (two KML and no doc.kml -> ambiguous_entry)": await ingest(tablePlan("kmz_ambiguous", "two_kml.kmz", {
            format: "kmz", geometry: { type: "native" },
        }), generated["two_kml.kmz"]),
        "KMZ (chosen by entry; wins over doc.kml)": await ingest(tablePlan("kmz_entry", "stations_docs.kmz", {
            format: "kmz", source: { type: "upload", filename: "stations_docs.kmz", entry: "sub/stations.kml" }, geometry: { type: "native" },
        }), generated["stations_docs.kmz"]),
        "KMZ (not a zip -> read_failed)": await ingest(tablePlan("kmz_broken", "a.kmz", { format: "kmz", geometry: { type: "native" } }), text("x")),
        "FileGDB (zip of a .gdb folder; OBJECTID stays as a column)": await ingest(tablePlan("gdb", "stations_gdb.zip", {
            format: "filegdb", geometry: { type: "native" },
        }), generated["stations_gdb.zip"]),
        "FileGDB (zip with the contents at the top level, layer specified)": await ingest(tablePlan("gdb_flat", "stations_gdb_flat.zip", {
            format: "filegdb", source: { type: "upload", filename: "stations_gdb_flat.zip", layer: "stations" }, geometry: { type: "native" },
        }), generated["stations_gdb_flat.zip"]),
        "FileGDB (missing layer)": await ingest(tablePlan("gdb_nolayer", "stations_gdb.zip", {
            format: "filegdb", source: { type: "upload", filename: "stations_gdb.zip", layer: "nothing" }, geometry: { type: "native" },
        }), generated["stations_gdb.zip"]),
        "FileGDB (system tables cannot be chosen as a layer)": await ingest(tablePlan("gdb_system", "stations_gdb.zip", {
            format: "filegdb", source: { type: "upload", filename: "stations_gdb.zip", layer: "GDB_Items" }, geometry: { type: "native" },
        }), generated["stations_gdb.zip"]),
        "FileGDB (two .gdb -> ambiguous_entry)": await ingest(tablePlan("gdb_ambiguous", "two_gdb.zip", {
            format: "filegdb", geometry: { type: "native" },
        }), generated["two_gdb.zip"]),
        "FileGDB (.gdb chosen by entry)": await ingest(tablePlan("gdb_entry", "two_gdb.zip", {
            format: "filegdb", source: { type: "upload", filename: "two_gdb.zip", entry: "b/second.gdb" }, geometry: { type: "native" },
        }), generated["two_gdb.zip"]),
        "FileGDB (zip without .gdb -> entry_not_found)": await ingest(tablePlan("gdb_none", "stations_shp.zip", {
            format: "filegdb", geometry: { type: "native" },
        }), generated["stations_shp.zip"]),
        "FileGDB (encoding specified -> unsupported_encoding)": await ingest(tablePlan("gdb_enc", "stations_gdb.zip", {
            format: "filegdb", encoding: "Shift_JIS", geometry: { type: "native" },
        }), generated["stations_gdb.zip"]),
        "DXF (points; no SRID)": await ingest(tablePlan("dxf", "stations.dxf", {
            format: "dxf", geometry: { type: "native", srid: 4326 },
        }), generated["stations.dxf"]),
        // When columns is omitted, columns starting with kz_ are imported with the src_ prefix (the success side is in the golden ingest_ja). It fails if the renamed names overlap.
        "source column name cannot be an identifier (src_ + the reserved name kz_memo already exists)": await ingest(tablePlan("bad_names", "bad.csv"), text("kz_memo,src_kz_memo\n1,2\n")),
        "source columns id, uid and created_at can still be imported": await ingest(tablePlan("plain_ids", "ids.csv"), text("id,uid,created_at\n1,a,2024-01-01\n")),
        "no columns": await ingest(tablePlan("no_column", "nocol.csv", { columns: [{ source: "a", name: "a", include: false }] }), text("a\n1\n")),
        "a Plan column is not in the source": await ingest(tablePlan("no_source", "a.csv", { columns: [{ source: "zzz", name: "z" }] }), text("a\n1\n")),
        "type conversion fails (in DuckDB; nothing is created in PG)": await ingest(tablePlan("bad_int", "a.csv", {
            columns: [{ source: "a", name: "a", type: "integer" }],
        }), text("a\n1\nabc\n")),
        // Cut shapes that jump 180 degrees or more at the antimeridian at +-180: A (polygon) and B (line) are cut. C (does not cross), D (already split at +-180),
        // E (touches a pole) and F (a world rectangle from -180 to 180) are not cut. summary.antimeridian_cut is the number of rows cut. The geometry type becomes Multi.
        "CSV (WKT: shapes crossing the antimeridian are cut at +-180)": await ingest(tablePlan("antimeridian", "antimeridian.csv", {
            geometry: { type: "wkt", source: "wkt", srid: 4326 },
        }), text([
            "name,wkt",
            'A,"POLYGON((178 50, -179 50, -179 52, 178 52, 178 50))"',
            'B,"LINESTRING(170 10, -170 12)"',
            'C,"POLYGON((10 10, 20 10, 20 20, 10 20, 10 10))"',
            'D,"MULTIPOLYGON(((172 51, 180 51, 180 53, 172 53, 172 51)), ((-180 51, -165 51, -165 53, -180 53, -180 51)))"',
            'E,"POLYGON((170 -90, -170 -90, -170 -80, 170 -80, 170 -90))"',
            'F,"POLYGON((-180 -10, 180 -10, 180 10, -180 10, -180 -10))"',
        ].join("\n") + "\n")),
        // Cutting one row of a polygon-only file mixes Polygon and MultiPolygon -> aligned to a MultiPolygon column (not Geometry)
        "CSV (WKT: cutting one row with only polygons -> MultiPolygon column)": await ingest(tablePlan("antimeridian_poly", "antimeridian_poly.csv", {
            geometry: { type: "wkt", source: "wkt", srid: 4326 },
        }), text('name,wkt\nA,"POLYGON((178 50, -179 50, -179 52, 178 52, 178 50))"\nC,"POLYGON((10 10, 20 10, 20 20, 10 20, 10 10))"\n')),
        // Cut before dissolve: two polygons that jump in a 4326 GeoJSON (178E-179W and 179E-178W) are grouped by g. Because they are cut first and then grouped,
        // the result is two polygons on both sides of +-180 (178E-180 and 180-178W). Grouping shapes that covered the opposite side would be wrong.
        "GeoJSON (cut at the antimeridian before dissolve)": await ingest(tablePlan("antimeridian_dissolve", "antimeridian.geojson", {
            format: "geojson", geometry: { type: "native" }, columns: [{ source: "g", name: "g" }], dissolve: { by: ["g"] },
        }), text(JSON.stringify({ type: "FeatureCollection", features: [
            { type: "Feature", properties: { g: "a" }, geometry: { type: "Polygon", coordinates: [[[178, 50], [-179, 50], [-179, 52], [178, 52], [178, 50]]] } },
            { type: "Feature", properties: { g: "a" }, geometry: { type: "Polygon", coordinates: [[[179, 51], [-178, 51], [-178, 53], [179, 53], [179, 51]]] } },
        ] }))),
        // One polygon in a projected CRS (EPSG:3832, Mercator centered on the Pacific) converted to 4326 has vertices split between 178 and -179 -> cut.
        // Imported in the projected CRS as is, it is not cut.
        "CSV (WKT: a polygon that crosses the antimeridian when EPSG:3832 -> 4326)": await (async () => {
            const csv = text('name,wkt\nA,"POLYGON((3116945.74 6413524.59, 3450904.21 6413524.59, 3450904.21 6766432.49, 3116945.74 6766432.49, 3116945.74 6413524.59))"\n')
            const to4326 = await ingest(tablePlan("antimeridian_3832", "a3832.csv", { geometry: { type: "wkt", source: "wkt", srid: 3832, transform_srid: 4326 } }), csv)
            const keep = await ingest(tablePlan("antimeridian_3832_keep", "a3832.csv", { geometry: { type: "wkt", source: "wkt", srid: 3832 } }), csv)
            return { to4326, keep: { status: keep.status, antimeridian_cut: keep.summary?.antimeridian_cut ?? null, geom_type: keep.summary?.geometry?.geom_type } }
        })(),
        // Split by world grid square: one row becomes 2 rows at a secondary mesh boundary, with mesh_code and src_no columns and properties.split.
        // Importing again without splitting removes properties.split
        "CSV (WKT: split by world grid square)": await (async () => {
            const splitInfo = async () => (await admin.query(`SELECT properties::jsonb -> 'split' AS split FROM ${SYSTEM_SCHEMA}.tables_info_live
                WHERE table_schema = 'golden_i' AND table_name = 'split_wm'`)).rows[0]?.split ?? null
            const wkt = text('name,wkt\nA,"POLYGON((139.70 35.60, 139.80 35.60, 139.80 35.62, 139.70 35.62, 139.70 35.60))"\nB,"POINT(139.71 35.61)"\n')
            const geometry = { type: "wkt", source: "wkt", srid: 4326 }
            const first = await ingest(tablePlan("split_wm", "split.csv", { geometry, split: { level: 2 } }), wkt)
            const firstSplit = await splitInfo()
            const again = await ingest(tablePlan("split_wm", "split.csv", { geometry, target: { schema: "golden_i", table: "split_wm", if_exists: "replace" } }), wkt)
            return { first, split: firstSplit, again: { status: again.status, error: again.error, summary: again.summary }, split_after_replace: await splitInfo() }
        })(),
        // A MultiPolygon with a single part is aligned to the singular type (Polygon), but not when replacing into an existing MultiPolygon column
        // (otherwise it gave not_replaceable). When creating new, it stays Polygon as before.
        "CSV (WKT: replace a table of MultiPolygon with a one-part Multi)": await (async () => {
            const geometry = { type: "wkt", source: "wkt", srid: 4326 }
            const two = text('name,wkt\nA,"MULTIPOLYGON(((139.70 35.60, 139.71 35.60, 139.71 35.61, 139.70 35.60)), ((139.72 35.60, 139.73 35.60, 139.73 35.61, 139.72 35.60)))"\n')
            const one = text('name,wkt\nB,"MULTIPOLYGON(((139.70 35.60, 139.71 35.60, 139.71 35.61, 139.70 35.60)))"\n')
            const first = await ingest(tablePlan("multi_keep", "two.csv", { geometry }), two)
            const replaced = await ingest(tablePlan("multi_keep", "one.csv", { geometry, target: { schema: "golden_i", table: "multi_keep", if_exists: "replace" } }), one)
            const fresh = await ingest(tablePlan("multi_single", "one.csv", { geometry }), one)
            // Replace into an append table (_live): the column types must fit (this used to fail with not_replaceable, columns differ)
            const appendFirst = await ingest(tablePlan("multi_keep_a", "two.csv", { geometry, table_mode: "append" }), two)
            const appendReplaced = await ingest(tablePlan("multi_keep_a", "one.csv", {
                geometry, table_mode: "append", key_columns: ["name"], target: { schema: "golden_i", table: "multi_keep_a", if_exists: "replace" },
            }), one)
            const geomType = (r: any) => r.summary?.geometry?.geom_type ?? null
            const brief = (r: any) => ({ status: r.status, error: r.error, row_count: r.row_count, geom_type: geomType(r) })
            return {
                first: { status: first.status, geom_type: geomType(first) },
                replaced: brief(replaced),
                fresh: { status: fresh.status, geom_type: geomType(fresh) },
                append_first: { status: appendFirst.status, geom_type: geomType(appendFirst) },
                append_replaced: brief(appendReplaced),
            }
        })(),
    }
    result["09 per format"] = formats

    // Split by world grid square: code_join and geocode split inside PG. The PG expression (SplitInPgSql) must make the same rows as the DuckDB macro (SplitByWorldMesh)
    // (count, area and length per mesh; the vertex order can differ by GEOS version, so it is not compared)
    result["09b split by world grid square (PG expression and DuckDB)"] = await (async () => {
        const circleWkt = (cx: number, cy: number, r: number, n: number) =>
            `POLYGON((${Array.from({ length: n + 1 }, (_v, i) => { const a = 2 * Math.PI * (i % n) / n; return `${cx + r * Math.cos(a)} ${cy + r * Math.sin(a)}` }).join(", ")}))`
        const SHAPES = [
            "POLYGON((139.70 35.60, 139.90 35.60, 139.90 35.70, 139.70 35.70, 139.70 35.60), (139.74 35.65, 139.76 35.65, 139.76 35.68, 139.74 35.68, 139.74 35.65))",
            "MULTIPOLYGON(((139.71 35.61, 139.72 35.61, 139.72 35.62, 139.71 35.61)), ((139.80 35.68, 139.81 35.68, 139.81 35.69, 139.80 35.68)))",
            "LINESTRING(139.70 35.60, 139.90 35.70)",
            "LINESTRING(139.75 35.60, 139.75 35.65)",
            "MULTIPOINT((139.71 35.61), (139.75 35.6666666667), (-0.5 -0.5))",
            circleWkt(139.8, 35.65, 0.03, 300),
            "POLYGON((179.95 10.0, 180.05 10.0, 180.05 10.05, 179.95 10.05, 179.95 10.0))",
            "POLYGON((-0.05 -0.05, 0.05 -0.05, 0.05 0.05, -0.05 0.05, -0.05 -0.05))",
            "POLYGON((139.70 35.60, 139.80 35.70, 139.80 35.60, 139.70 35.70, 139.70 35.60))",
            "POLYGON((-73.99 40.70, -73.90 40.70, -73.90 40.80, -73.99 40.80, -73.99 40.70))",
            "GEOMETRYCOLLECTION(POLYGON((139.70 35.60, 139.72 35.62, 139.72 35.60, 139.70 35.62, 139.70 35.60)), POINT(139.76 35.68), LINESTRING(139.80 35.61, 139.81 35.61))",
            // Polygons and lines that jump 180 degrees or more at the antimeridian (cut at +-180, then split), and polygons already split at +-180
            "POLYGON((179.9 10.0, -179.9 10.0, -179.9 10.05, 179.9 10.05, 179.9 10.0))",
            // Lines that do not pass through a mesh corner (passing exactly through a corner leaves a near-zero-length sliver on one side only because of GEOS error; this happens regardless of the antimeridian)
            "LINESTRING(179.93 20.003, -179.91 20.027)",
            "MULTIPOLYGON(((179.9 30.0, 180 30.0, 180 30.05, 179.9 30.05, 179.9 30.0)), ((-180 30.0, -179.9 30.0, -179.9 30.05, -180 30.05, -180 30.0)))",
        ]
        const postgis = (await admin.query("SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'")).rows[0].nspname as string
        const pgLit = (v: string) => `'${v.replaceAll("'", "''")}'`
        const { instance: inst, connection: dd } = await OpenIngestDuckDB()
        const out: Record<string, unknown> = {}
        try {
            for (const sql of IngestMacrosSql()) { await dd.run(sql) }
            for (const level of [2, 4]) {
                const split = { level, max_vertices: 64, code_column: "world_mesh", part_column: "src_no" }
                await dd.run(`CREATE OR REPLACE TABLE kz_t AS SELECT * FROM (VALUES ${SHAPES.map((w, i) => `('${i + 1}', ST_GeomFromText(${pgLit(w)}))`).join(", ")}) t(c0, kz_geom)`)
                await dd.run("INSERT INTO kz_t VALUES ('99', NULL)")
                await SplitByWorldMesh(dd, "kz_t", "kz_geom", 1, split)
                const duckRows = (await dd.runAndReadAll(`SELECT CAST(c2 AS BIGINT) AS k, c1 AS code, count(kz_geom) AS n, round(sum(ST_Area(kz_geom)), 12) AS area,
                    round(sum(ST_Length(kz_geom)), 12) AS len, max(ST_NPoints(kz_geom)) AS maxp FROM kz_t WHERE kz_geom IS NOT NULL GROUP BY ALL ORDER BY k, code`)).getRowObjectsJS()
                const source = `(VALUES ${SHAPES.map((w, i) => `(${i + 1}::bigint, "${postgis}".st_geomfromtext(${pgLit(w)}, 4326))`).join(", ")}) AS src(k, g)`
                const pgRows = (await admin.query(`SELECT k, code, count(g)::int AS n, round(sum("${postgis}".st_area(g))::numeric, 12)::float8 AS area,
                    round(sum("${postgis}".st_length(g))::numeric, 12)::float8 AS len, max("${postgis}".st_npoints(g)) AS maxp
                    FROM (${SplitInPgSql({ source, key: "k", geom: "g", srid: 4326, postgis, split })}) p GROUP BY k, code ORDER BY k, code`)).rows
                const norm = (r: any) => JSON.stringify({ k: Number(r.k), code: r.code, n: Number(r.n), area: Number(r.area), len: Number(r.len), maxp: Number(r.maxp) <= 64 })
                const a = duckRows.map(norm)
                const b = pgRows.map(norm)
                out[`level ${level}`] = { cells: a.length, same: JSON.stringify(a) === JSON.stringify(b), only_duckdb: a.filter(x => !b.includes(x)).slice(0, 5), only_pg: b.filter(x => !a.includes(x)).slice(0, 5) }
            }
        } finally {
            dd.closeSync()
            inst.closeSync()
        }
        return out
    })()

    // Cut at the antimeridian: the shape from DuckDB (CutAtAntimeridian) and the count from PG (AntimeridianCutRowsPgSql) must equal the DuckDB count
    result["09c cut at the antimeridian (DuckDB and PG)"] = await (async () => {
        const SHAPES: [string, string][] = [
            ["polygon (178 to -179)", "POLYGON((178 50, -179 50, -179 52, 178 52, 178 50))"],
            ["line (170 to -170)", "LINESTRING(170 10, -170 12)"],
            ["line with Z (shifted by PROJ)", "LINESTRING Z(170 10 5, -170 12 7)"],
            ["polygon with a hole", "POLYGON((175 0, -175 0, -175 10, 175 10, 175 0), (178 2, -178 2, -178 8, 178 8, 178 2))"],
            ["only one part of a Multi crosses", "MULTIPOLYGON(((172 51, 175 51, 175 53, 172 53, 172 51)), ((179 40, -179 40, -179 42, 179 42, 179 40)))"],
            ["collection (a crossing polygon and a point)", "GEOMETRYCOLLECTION(POLYGON((178 50, -179 50, -179 52, 178 52, 178 50)), POINT(179 51))"],
            ["180 written as -180 (170 to -180)", "POLYGON((170 0, -180 0, -180 5, 170 5, 170 0))"],
            ["already split at +-180", "MULTIPOLYGON(((172 51, 180 51, 180 53, 172 53, 172 51)), ((-180 51, -165 51, -165 53, -180 53, -180 51)))"],
            ["does not cross", "POLYGON((10 10, 20 10, 20 20, 10 20, 10 10))"],
            ["touches the pole", "POLYGON((170 -90, -170 -90, -170 -80, 170 -80, 170 -90))"],
            ["still 180 degrees or more after shifting (a line around the world)", "LINESTRING(-170 0, -60 0, 60 0, 170 0)"],
            ["world rectangle (-180 to 180)", "POLYGON((-180 -10, 180 -10, 180 10, -180 10, -180 -10))"],
            ["outside +-180 (190) is not cut (stage 2 when splitting)", "POLYGON((175 0, 190 0, 190 5, 175 5, 175 0))"],
            ["point", "POINT(179 0)"],
        ]
        const postgis = (await admin.query("SELECT n.nspname FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'postgis'")).rows[0].nspname as string
        const pgLit = (v: string) => `'${v.replaceAll("'", "''")}'`
        const { instance: inst, connection: dd } = await OpenIngestDuckDB()
        try {
            await dd.run(`CREATE OR REPLACE TABLE kz_t AS SELECT * FROM (VALUES ${SHAPES.map(([, w], i) => `(${i + 1}, ST_GeomFromText(${pgLit(w)}))`).join(", ")}) t(k, kz_geom)`)
            await dd.run("INSERT INTO kz_t VALUES (99, NULL)")
            const cut = await CutAtAntimeridian(dd, "kz_t", "kz_geom")
            const rows = (await dd.runAndReadAll(`SELECT k, CASE WHEN ST_HasZ(kz_geom) THEN ST_AsText(kz_geom) ELSE ST_AsText(ST_ReducePrecision(kz_geom, 0.000001)) END AS wkt, ST_XMin(kz_geom) >= -180 AND ST_XMax(kz_geom) <= 180 AS inside,
                round(ST_Area(kz_geom), 9) AS area FROM kz_t ORDER BY k`)).getRowObjectsJS() as { k: number, wkt: string | null, inside: boolean | null, area: number | null }[]
            const source = `(VALUES ${SHAPES.map(([, w], i) => `(${i + 1}::bigint, "${postgis}".st_geomfromtext(${pgLit(w)}, 4326))`).join(", ")}) AS src(k, g)`
            const pg = Number((await admin.query(AntimeridianCutRowsPgSql({ source, key: "k", geom: "g", srid: 4326, postgis }))).rows[0].n)
            // Convex hull of a raster (RasterFootprintSql in raster_table.ts): look at the retained meshes (secondary) by the four corner points of a range that crosses (179.5E to 179.5W).
            // Passing two boxes shifts the longitude before comparing, so only the meshes inside the range remain. Without boxes (the old way) the hull covers the opposite side (179.5W to 179.5E),
            // which drops meshes inside the range and keeps those outside (with edge points as well as corners, it becomes a band around the world).
            for (const sql of IngestMacrosSql()) { await dd.run(sql) }
            const corners: [number, number][] = [[179.5, 51.2], [-179.5, 51.2], [-179.5, 51.6], [179.5, 51.6]]
            const cells = { "inside the range (179.7 E)": [179.7, 51.4], "inside the range (179.7 W)": [-179.7, 51.4], "outside to the east (179.3 E)": [179.3, 51.4], "outside to the west (179.3 W)": [-179.3, 51.4], "the opposite side (0 degrees)": [0.1, 51.4] }
            const footprint = async (bounds: [number, number, number, number][]) => {
                const fp = RasterFootprintSql(corners, bounds)!
                const out: Record<string, boolean> = {}
                for (const [label, [x, y]] of Object.entries(cells)) {
                    const r = (await dd.runAndReadAll(`WITH ${fp.cte}, c AS (SELECT kz_global_wm_code_at(${x}, ${y}, 2) AS wm_code) SELECT ${fp.where} AS keep FROM c, kz_footprint`)).getRowObjectsJS()[0] as { keep: boolean }
                    out[label] = r.keep
                }
                return out
            }
            return {
                "cut rows (DuckDB)": cut,
                "cut rows (PG)": pg,
                rows: Object.fromEntries(rows.map(r => [SHAPES[r.k - 1]?.[0] ?? "NULL", { wkt: r.wkt, inside: r.inside, area: r.area }])),
                "raster convex hull (two boxes)": await footprint([[179.5, 51.2, 180, 51.6], [-180, 51.2, -179.5, 51.6]]),
                "raster convex hull (no boxes passed = the old way)": await footprint([]),
            }
        } finally {
            dd.closeSync()
            inst.closeSync()
        }
    })()
    const zipDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-zip-"))
    const zipPath = path.join(zipDir, "evil.zip")
    writeFileSync(zipPath, generated["evil.zip"])
    formats["zip extraction (ExtractZip)"] = {
        "extracted": (await ExtractZip(zipPath, path.join(zipDir, "out"), 1024 * 1024, new AbortController().signal)).sort(),
        "nothing is written outside": [existsSync(path.join(zipDir, "evil.txt")), existsSync("/abs.txt")],
        "over the limit": await ExtractZip(zipPath, path.join(zipDir, "out2"), 10, new AbortController().signal)
            .then(() => "ok").catch(e => e.reason ?? e.message),
        "narrowing what is extracted": (await ExtractZip(zipPath, path.join(zipDir, "out4"), 1024 * 1024, new AbortController().signal,
            (await ReadZipDirectory(zipPath)).filter(e => e.rawName.startsWith("data/")))).sort(),
    }
    const truncatedZip = path.join(zipDir, "truncated.zip")
    writeFileSync(truncatedZip, generated["evil.zip"].subarray(0, Math.floor(generated["evil.zip"].length / 2)))
    formats["zip listing (ReadZipDirectory)"] = {
        "listing (path is null for what is not extracted)": (await ReadZipDirectory(zipPath))
            .map(e => ({ name: e.name, path: e.path, size: e.size > 0 }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        "truncated zip (no central directory)": await ReadZipDirectory(truncatedZip)
            .then(() => "ok").catch(e => ({ reason: e.reason ?? null, message: e.message })),
        "import of a truncated zip": await ingest(tablePlan("shp_truncated", "truncated.zip", {
            format: "shapefile", geometry: { type: "native" },
        }), readFileSync(truncatedZip)),
    }

    // ---- 10. append tables ----
    const appended = await ingest(tablePlan("logs_a", "logs.csv", {
        table_mode: "append",
        geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
        columns: [{ source: "name", name: "name" }, { source: "lon", name: "lon", type: "double precision" }, { source: "lat", name: "lat", type: "double precision" }],
    }), text("name,lon,lat\nA,139.7,35.6\nB,135.5,34.7\n"))
    // Writes from outside kazamap (with the effective role): a new version of A, a deleted version of B, a new entity without uid
    const asWriter = async (sql: string) => {
        await admin.query("BEGIN")
        try {
            await admin.query(`SET LOCAL ROLE ${WRITER}`)
            const r = await admin.query(sql)
            await admin.query("COMMIT")
            return r
        } catch (e) {
            await admin.query("ROLLBACK")
            return { error: (e as Error).message }
        }
    }
    const liveBefore = (await admin.query("SELECT name FROM golden_i.logs_a_live ORDER BY name")).rows.map(r => r.name)
    await asWriter(`INSERT INTO golden_i.logs_a (kz_uid, name, lon, lat, geom)
        SELECT kz_uid, 'A2', lon, lat, geom FROM golden_i.logs_a_live WHERE name = 'A'`)
    await asWriter(`INSERT INTO golden_i.logs_a (kz_uid, kz_deleted_at, name)
        SELECT kz_uid, clock_timestamp(), name FROM golden_i.logs_a_live WHERE name = 'B'`)
    await asWriter(`INSERT INTO golden_i.logs_a (name) VALUES ('C')`)
    const notRefreshed = (await admin.query("SELECT name FROM golden_i.logs_a_live ORDER BY name")).rows.map(r => r.name)
    const refreshed = await asWriter("REFRESH MATERIALIZED VIEW CONCURRENTLY golden_i.logs_a_live")
    result["10 append table"] = {
        "import": appended,
        // After REFRESH CONCURRENTLY the physical order is undefined, so order by name
        "_live": await inspectTable("golden_i", "logs_a_live", "name"),
        "tables_info of _live": await inspectInfo("golden_i", "logs_a_live"),
        "_live right after the import": liveBefore,
        "right after an outside append (before REFRESH)": notRefreshed,
        "REFRESH CONCURRENTLY (effective role)": "error" in refreshed ? refreshed : "ok",
        "_live after REFRESH": (await admin.query("SELECT name, kz_uid ~ '^[1345679ACDEFGHJKLMNPRTVWXZ-]{19}$' AS uid_ok, kz_created_at < kz_updated_at AS has_history FROM golden_i.logs_a_live ORDER BY name")).rows,
        "number of base versions": Number((await admin.query("SELECT count(*) FROM golden_i.logs_a")).rows[0].count),
        "source column names starting with kz_ (names used inside _live; src_ + the name already exists)": await ingest(tablePlan("logs_internal", "a.csv", { table_mode: "append" }), text("kz_rn,src_kz_rn\n1,2\n")),
    }

    // ---- 15. original names (renaming a column or table keeps it in column_labels / label of tables_info) ----
    result["15 original names"] = await (async () => {
        const { ImportTableLabel } = await import("kazamap-shared/ingest/labels")
        const labelsOf = async (table: string) => (await admin.query(`
            SELECT properties::jsonb -> 'column_labels' AS column_labels, properties::jsonb -> 'label' AS label,
                   (SELECT count(*)::int FROM ${SYSTEM_SCHEMA}.tables_info h WHERE h.uid = l.uid) AS versions
            FROM ${SYSTEM_SCHEMA}.tables_info_live l WHERE table_schema = 'golden_i' AND table_name = $1`, [table])).rows[0] ?? null
        const run = async (p: Record<string, unknown>, file: Buffer) => {
            const r = await ingest(p, file)
            return r.status === "succeeded" ? { status: r.status, ...await labelsOf((p as any).target.table) } : r
        }
        /** Alias the user set on screen (the version with changed properties, same as PUT /tables/:uid adds; column_labels is merged per key) */
        const putLabels = async (table: string, props: Record<string, unknown>) => {
            const cols = `structure_hash, deleted_at, created_user_uid, tags, type, table_type, table_schema, table_name, table_oid, columns, primary_columns,
                geom_columns, is_writable, has_live, live_uid, is_hidden, read_roles, write_roles, status, comment, schema_comment`
            // Reading tables_info_live in the same statement makes the REFRESH of the INSERT trigger fail (same as table_scan.ts), so look up the uid first
            const uid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_i' AND table_name = $1`, [table])).rows[0].uid
            const r = await admin.query(`
                INSERT INTO ${SYSTEM_SCHEMA}.tables_info (uid, created_at, properties, ${cols})
                SELECT uid, clock_timestamp(), (COALESCE(properties::jsonb, '{}'::jsonb) || $2::jsonb
                    || jsonb_build_object('column_labels', COALESCE(properties::jsonb -> 'column_labels', '{}'::jsonb) || ($2::jsonb -> 'column_labels')))::json, ${cols}
                FROM (
                    SELECT DISTINCT ON (uid) * FROM ${SYSTEM_SCHEMA}.tables_info
                    WHERE uid = $1
                    ORDER BY uid, created_at DESC, id DESC
                ) t`, [uid, JSON.stringify(props)])
            return r.rowCount
        }
        const treeCsv = text("樹高,住所,name,メモ\n12.5,東京都千代田区,a,x\n")
        const treeColumns = [
            { source: "樹高", name: "tree_height", type: "double precision" }, { source: "住所", name: "address" },
            { source: "name", name: "name" }, { source: "メモ", name: "memo" },
        ]
        const fresh = await run(tablePlan("trees", "樹木.csv", { columns: treeColumns }), treeCsv)
        const userPut = await putLabels("trees", { label: "街路樹", column_labels: { tree_height: "高さ（m）" } })
        const appended = await run(tablePlan("trees", "樹木.csv", {
            target: { schema: "golden_i", table: "trees", if_exists: "append", fit_columns: true },
            columns: [...treeColumns, { source: "樹種", name: "species" }],
        }), text("樹高,住所,name,メモ,樹種\n3,大阪市,b,y,ケヤキ\n"))
        const replacedKeep = await run(tablePlan("trees", "樹木.csv", {
            target: { schema: "golden_i", table: "trees", if_exists: "replace" },
            columns: treeColumns.filter(c => c.source !== "メモ"),
        }), text("樹高,住所,name\n4,京都市,c\n"))
        const replaced = await run(tablePlan("trees", "樹木.csv", {
            target: { schema: "golden_i", table: "trees", if_exists: "replace", fit_columns: true },
            columns: treeColumns.filter(c => c.source !== "メモ"),
        }), text("樹高,住所,name\n4,京都市,c\n"))
        const again = await run(tablePlan("trees", "樹木.csv", {
            target: { schema: "golden_i", table: "trees", if_exists: "append" },
            columns: treeColumns.filter(c => c.source !== "メモ"),
        }), text("樹高,住所,name\n5,神戸市,d\n"))
        const long = "あ".repeat(130)
        const longLabel = await run(tablePlan("trees_long", "trees_long.csv", { columns: [{ source: long, name: "long_name" }] }), text(`${long}\n1\n`))
        const plan15 = (patch: Record<string, unknown>) => validate(tablePlan("t", "樹木.csv", patch))
        const tableLabel = (patch: Record<string, unknown>) => {
            const r = ParseImportPlan(tablePlan("t", "樹木.csv", patch))
            return !r.ok ? r.issues : r.plan.kind === "table" ? ImportTableLabel(r.plan) : null
        }
        return {
            "new (renamed columns keep the original name; the table keeps the original file name)": fresh,
            "the user sets an alias": userPut,
            "append (the user's alias is not overwritten; aliases of added columns are added)": appended,
            "replace (a column only in the table stays = its alias stays)": replacedKeep,
            "replace (fit_columns: rebuilt in the shape of the file = aliases of removed columns are dropped)": replaced,
            "append of the same import (no new version if properties are the same)": again,
            "per-column label (a string is used; null is not written)": await run(tablePlan("trees_label", "樹木.csv", {
                columns: [{ ...treeColumns[0], label: " 樹の高さ " }, { ...treeColumns[1], label: null }, treeColumns[2], treeColumns[3]],
            }), treeCsv),
            "all columns and target with label: null (original names are not kept = the check on the screen is off)": await run(tablePlan("trees_none", "樹木.csv", {
                target: { schema: "golden_i", table: "trees_none", label: null },
                columns: treeColumns.map(c => ({ ...c, label: null })),
            }), treeCsv),
            "target label is a string (columns omitted = no alias is written)": await run(tablePlan("trees_named", "樹木.csv", {
                target: { schema: "golden_i", table: "trees_named", label: " 街路樹（2026） " },
            }), treeCsv),
            "original names over 128 characters are cut": "column_labels" in longLabel ? { ...longLabel, column_labels: Object.fromEntries(Object.entries(longLabel.column_labels ?? {}).map(([k, v]) => [k, `${String(v).length} chars`])) } : longLabel,
            "table display name": {
                "same as the file name": tableLabel({ target: { schema: "golden_i", table: "樹木" } }),
                "written when target label is omitted even if all columns have label: null": tableLabel({ columns: [{ source: "樹高", name: "tree_height", label: null }] }),
                "same as the sheet name": tableLabel({ format: "xlsx", source: { type: "upload", filename: "一覧.xlsx" }, sheet: "trees", target: { schema: "golden_i", table: "trees" } }),
                "common prefix of entries (not cut in the middle of digits)": tableLabel({ source: { type: "upload", filename: "a.zip", entries: ["樹木_2025.csv", "sub/樹木_2026.csv"] } }),
                "common prefix of entries (ends in the middle of a word = that word is dropped)": tableLabel({ source: { type: "upload", filename: "a.zip", entries: ["trees-east.csv", "trees-west.csv"] } }),
                "common prefix of entries (ends in the middle of a word and nothing is left)": tableLabel({ source: { type: "upload", filename: "a.zip", entries: ["trees.csv", "treat.csv"] } }),
                "no common prefix of entries": tableLabel({ source: { type: "upload", filename: "a.zip", entries: ["a.csv", "b.csv"] } }),
                "one entry": tableLabel({ source: { type: "upload", filename: "a.zip", entry: "dir/公園.csv" } }),
                "file of a URL": tableLabel({ source: { type: "url", url: "https://example.com/data/%E5%85%AC%E5%9C%92.csv" } }),
            },
            "validation": {
                "label on the kz_uid column": plan15({ columns: [{ source: "kz_uid", name: "kz_uid", label: "ID" }] }),
                "label of 129 characters": plan15({ columns: [{ source: "a", name: "a", label: "あ".repeat(129) }] }),
                "label of only spaces": plan15({ columns: [{ source: "a", name: "a", label: "  " }] }),
                "target label of 129 characters": plan15({ target: { schema: "golden_i", table: "t", label: "あ".repeat(129) } }),
            },
        }
    })()

    // ---- 11. privileges at run time, conflicts, nothing left on failure ----
    const infoCount = async () => Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.tables_info`)).rows[0].count)
    const infoBefore = await infoCount()
    const rollback = await ingest(tablePlan("rollback_t", "a.csv", {
        target: { schema: "golden_i_rollback", table: "rollback_t", create_schema: true },
        // numeric is read by PG (DuckDB passes strings as they are), so it fails midway through COPY
        columns: [{ source: "a", name: "a", type: "numeric" }],
    }), text("a\n1\n2\nabc\n"), DBCREATOR_USER)
    result["11 privileges at run time, races, failures"] = {
        "CREATE revoked after acceptance (forbidden_schema)": await ingest(tablePlan("race_revoke", "a.csv"), text("a\n1\n")),
        "a table of the same name appeared after acceptance (table_exists)": await ingest(tablePlan("race_exists", "a.csv"), text("a\n1\n")),
        "failure in the middle of COPY (the new schema is not left either)": rollback,
        "the schema is not left": (await admin.query("SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = 'golden_i_rollback'")).rows[0].n,
        "no row added to tables_info": await infoCount() - infoBefore,
        "import into a new schema (the owner is the effective role)": await ingest(tablePlan("in_new_schema", "a.csv", {
            target: { schema: "golden_i_rollback", table: "in_new_schema", create_schema: true },
        }), text("a\n1\n"), DBCREATOR_USER),
        "owner of the schema": (await admin.query("SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = 'golden_i_rollback'")).rows[0]?.owner ?? null,
    }

    // ---- 14. splitting an existing table ----
    // The source table is not one kazamap imported. It is read with the effective role: a row hidden by RLS is not seen, and columns without SELECT privilege are not copied.
    // part_column is the primary key (text), or a number from 1 when there is no primary key
    await admin.query(`
        CREATE TABLE golden_i.split_src (
            id int PRIMARY KEY, name text, kz_memo text, n numeric(5, 1), tags text[], secret text,
            geom geometry(MultiPolygon, 4326), other geometry(Point, 4326)
        );
        ALTER TABLE golden_i.split_src OWNER TO golden_owner;
        INSERT INTO golden_i.split_src VALUES
            (1, 'A', 'm', 1.5, '{x,y}', 's', ST_GeomFromText('MULTIPOLYGON(((139.70 35.60, 139.80 35.60, 139.80 35.62, 139.70 35.62, 139.70 35.60)))', 4326), ST_MakePoint(1, 1)),
            (2, 'B', NULL, NULL, NULL, 's', NULL, NULL),
            (3, 'hidden', NULL, NULL, NULL, 's', ST_Multi(ST_Buffer(ST_MakePoint(139.71, 35.61), 0.001)), NULL);
        GRANT SELECT ON golden_i.split_src TO ${WRITER};
        ALTER TABLE golden_i.split_src ENABLE ROW LEVEL SECURITY;
        CREATE POLICY split_src_writer ON golden_i.split_src FOR SELECT TO ${WRITER} USING (id <> 3);
        -- no primary key, plane rectangular coordinate system (6677), geometry without a constraint
        CREATE TABLE golden_i.split_plane (label text, g geometry);
        ALTER TABLE golden_i.split_plane OWNER TO golden_owner;
        INSERT INTO golden_i.split_plane VALUES
            ('p', ST_SetSRID(ST_MakePoint(-5000, -36000), 6677)),
            ('l', ST_SetSRID(ST_MakeLine(ST_MakePoint(-10000, -36000), ST_MakePoint(5000, -36000)), 6677));
        GRANT SELECT ON golden_i.split_plane TO ${WRITER};
        -- polygon with Z (Z is kept)
        CREATE TABLE golden_i.split_z (id int PRIMARY KEY, g geometry(PolygonZ, 4326));
        ALTER TABLE golden_i.split_z OWNER TO golden_owner;
        INSERT INTO golden_i.split_z VALUES (1, ST_GeomFromText('POLYGON Z((139.70 35.60 10, 139.80 35.60 10, 139.80 35.62 20, 139.70 35.62 20, 139.70 35.60 10))', 4326));
        GRANT SELECT ON golden_i.split_z TO ${WRITER};
        -- text primary key across 1,000-row batches (read by keyset). 'k0001' to 'k2500'; only 'k1500' is hidden by RLS
        CREATE TABLE golden_i.split_many (code text PRIMARY KEY, g geometry(Point, 4326));
        ALTER TABLE golden_i.split_many OWNER TO golden_owner;
        INSERT INTO golden_i.split_many SELECT 'k' || lpad(i::text, 4, '0'), ST_SetSRID(ST_MakePoint(139 + i * 0.0001, 35), 4326) FROM generate_series(1, 2500) i;
        GRANT SELECT ON golden_i.split_many TO ${WRITER};
        ALTER TABLE golden_i.split_many ENABLE ROW LEVEL SECURITY;
        CREATE POLICY split_many_writer ON golden_i.split_many FOR SELECT TO ${WRITER} USING (code <> 'k1500');
    `)
    {
        // kazamap_app has no USAGE on golden_i, so scan with the effective role
        const scan = await (Services.tables.post_scan as [Function, unknown])[0]({ path: [], data: {}, queryString: {} }, { userInfo: { user: WRITER_USER } })
        if ((scan.statusCode ?? 200) !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
    }
    // A scan needs SELECT on the table. After the scan, switch to per-column privileges (secret cannot be read; visibility continues to follow column privileges).
    await admin.query(`REVOKE SELECT ON golden_i.split_src FROM ${WRITER}; GRANT SELECT (id, name, kz_memo, n, tags, geom, other) ON golden_i.split_src TO ${WRITER}`)
    const tableUidOf = async (table: string) =>
        (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_i' AND table_name = $1`, [table])).rows[0]?.uid as string
    const srcUid = await tableUidOf("split_src")
    const planeUid = await tableUidOf("split_plane")
    const zUid = await tableUidOf("split_z")
    const splitPlan = (source: Record<string, unknown>, table: string, patch: Record<string, unknown> = {}) => ({
        version: 1, kind: "split", source: { type: "table", ...source }, target: { schema: "golden_i", table }, split: { level: 2 }, ...patch,
    })
    const runSplit = async (p: unknown, user: User = WRITER_USER) => {
        const res = await post(user, p, null)
        if (res.status !== 202) { return errorOf(res) }
        const r = await settle(res.body.rows[0].import_id)
        // live_uid (_live of append) changes per run, so replace it with a name
        return { status: r.status, source_name: r.source_name, row_count: r.row_count, error: r.error, summary: r.summary && { ...r.summary, live_uid: tableUidName(r.summary.live_uid) } }
    }
    const splitTable = async (table: string, order: string) => ({
        columns: (await admin.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a
            WHERE a.attrelid = ('golden_i.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows,
        rows: (await admin.query(`SELECT * FROM golden_i.${table} ORDER BY ${order}`)).rows.map(r => Object.fromEntries(Object.entries(r).map(([k, v]) =>
            [k, k === "kz_uid" ? typeof v : k === "geom" || k === "g" ? null : v]))),
        geoms: (await admin.query(`SELECT ST_AsText(${table === "split_plane_wm" ? "g" : "geom"}, 4) AS wkt FROM golden_i.${table} ORDER BY 1`)).rows.map(r => r.wkt),
        split: (await admin.query(`SELECT type, properties::jsonb -> 'split' AS split FROM ${SYSTEM_SCHEMA}.tables_info_live
            WHERE table_schema = 'golden_i' AND table_name = $1`, [table])).rows.map(r => ({ ...r, split: r.split && { ...r.split, table: r.split.table && { ...r.split.table, uid: r.split.table.uid === srcUid ? "<split_src>" : r.split.table.uid === planeUid ? "<split_plane>" : r.split.table.uid } } })),
    })
    const first = await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom" }, "split_src_wm"))
    const firstTable = await splitTable("split_src_wm", "src_no, world_mesh")
    const plane = await runSplit(splitPlan({ uid: planeUid, geometry_column: "g", srid: 6677 }, "split_plane_wm", { split: { level: 3, code_column: "mesh", part_column: "no" } }))
    result["14 splitting an existing table"] = {
        "primary key, RLS, column privileges (secret and other are not copied; kz_memo becomes src_kz_memo)": { ...first, table: firstTable },
        "no primary key, 6677 chosen for a column without SRID, points and lines (converted to 4326 and cut)": { ...plane, table: await splitTable("split_plane_wm", "no, mesh") },
        "no SRID chosen for a column without SRID (unknown_srid)": await runSplit(splitPlan({ uid: planeUid, geometry_column: "g" }, "split_plane_nosrid")),
        "polygon with Z (Z is kept)": await (async () => {
            const r = await runSplit(splitPlan({ uid: zUid, geometry_column: "g" }, "split_z_wm"))
            return { ...r, geoms: (await admin.query("SELECT ST_AsText(g, 4) AS wkt, format_type(atttypid, atttypmod) AS type FROM golden_i.split_z_wm, pg_attribute WHERE attrelid = 'golden_i.split_z_wm'::regclass AND attname = 'g' ORDER BY 1")).rows }
        })(),
        "the same name (table_exists at acceptance)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom" }, "split_src_wm")),
        "replace the same name (narrowing columns; swap)": await (async () => {
            const r = await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom", columns: ["name"] }, "split_src_wm", { target: { schema: "golden_i", table: "split_src_wm", if_exists: "replace" } }))
            return { ...r, table: await splitTable("split_src_wm", "src_no, world_mesh") }
        })(),
        "a dependent VIEW exists and the columns are the same (replaced by TRUNCATE)": await (async () => {
            await admin.query("CREATE VIEW golden_i.split_src_wm_v AS SELECT * FROM golden_i.split_src_wm")
            const r = await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom", columns: ["name"] }, "split_src_wm", { target: { schema: "golden_i", table: "split_src_wm", if_exists: "replace" } }))
            return { ...r, view_rows: (await admin.query("SELECT count(*)::int AS n FROM golden_i.split_src_wm_v")).rows[0].n }
        })(),
        "a dependent VIEW exists and the columns differ (not_replaceable)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom" }, "split_src_wm", { target: { schema: "golden_i", table: "split_src_wm", if_exists: "replace" } })),
        "a column without SELECT privilege specified (permission_denied)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom", columns: ["secret"] }, "split_secret")),
        "not a geometry column (invalid_plan)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "name" }, "split_not_geom")),
        "a missing column (invalid_plan)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom", columns: ["nothing"] }, "split_no_column")),
        "an invisible table (source_not_found at acceptance)": await runSplit(splitPlan({ uid: srcUid, geometry_column: "geom" }, "split_reader"), READER_USER),
        "a missing uid (source_not_found at acceptance)": await runSplit(splitPlan({ uid: "XXXX-XXXX-XXXX-XXXX", geometry_column: "geom" }, "split_none")),
        "validation: an added column is a reserved name or overlaps the geometry column, geometry column written in columns": validate(splitPlan({ uid: srcUid, geometry_column: "geom", columns: ["geom"] }, "x", {
            split: { level: 2, code_column: "kz_mesh", part_column: "geom" },
        })),
        "validation: there is no append": validate(splitPlan({ uid: srcUid, geometry_column: "geom" }, "x", { target: { schema: "golden_i", table: "x", if_exists: "append" } })),
        // A source table itself, and a table split from another source, are not replaced. create_schema cannot write.
        "the source table as the destination (a kazamap table; invalid_plan at acceptance)": await runSplit(splitPlan({ uid: await tableUidOf("split_src_wm"), geometry_column: "geom" }, "split_src_wm", {
            target: { schema: "golden_i", table: "split_src_wm", if_exists: "replace" },
        })),
        "replace into a table split from another source table (not_replaceable at acceptance)": await runSplit(splitPlan({ uid: planeUid, geometry_column: "g", srid: 6677 }, "split_src_wm", {
            target: { schema: "golden_i", table: "split_src_wm", if_exists: "replace" },
        })),
        "validation: create_schema cannot be written": validate(splitPlan({ uid: srcUid, geometry_column: "geom" }, "x", { target: { schema: "golden_i", table: "x", create_schema: true } })),
        "read 1,000 rows at a time by primary key (2,500 rows, text primary key, one row hidden by RLS)": await (async () => {
            const r = await runSplit(splitPlan({ uid: await tableUidOf("split_many"), geometry_column: "g" }, "split_many_wm", { split: { level: 1 } }))
            const t = (await admin.query(`SELECT count(*)::int AS rows, count(DISTINCT src_no)::int AS parts, min(src_no) AS first, max(src_no) AS last,
                count(*) FILTER (WHERE src_no = 'k1500')::int AS hidden FROM golden_i.split_many_wm`)).rows[0]
            return { ...r, table: t }
        })(),
        "the source table is unchanged": (await admin.query("SELECT count(*)::int AS n FROM golden_i.split_src")).rows[0].n,
    }

    // ---- 17. creating an empty table (kind: "create") ----
    result["17 creating an empty table"] = await (async () => {
        const createPlan = (table: string, patch: Record<string, unknown> = {}) => ({
            version: 1, kind: "create", target: { schema: "golden_i", table },
            columns: [{ name: "name", type: "text", label: "Name" }, { name: "n", type: "integer" }, { name: "at", type: "timestamptz" }],
            geometry: { type: "column", geom_type: "point" }, ...patch,
        })
        const created = async (table: string) => ({
            columns: (await admin.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null FROM pg_attribute a
                WHERE a.attrelid = ('golden_i.' || quote_ident($1))::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [table])).rows,
            rows: (await admin.query(`SELECT count(*)::int AS n FROM golden_i.${table}`)).rows[0].n,
            owner: (await admin.query("SELECT pg_get_userbyid(relowner) AS o FROM pg_class WHERE oid = ('golden_i.' || quote_ident($1))::regclass", [table])).rows[0].o === WRITER ? "<writer>" : "?",
            info: (await admin.query(`SELECT type, table_type, has_live, properties::jsonb - 'scan' AS properties FROM ${SYSTEM_SCHEMA}.tables_info_live
                WHERE table_schema = 'golden_i' AND table_name = $1`, [table])).rows,
        })
        const basic = await runSplit(createPlan("c_basic", { target: { schema: "golden_i", table: "c_basic", label: "Shop", group: "Work" } }))
        // Rows can be added to the created table (kz_uid is a server default)
        const inserted = (await admin.query(`SET ROLE ${WRITER}; INSERT INTO golden_i.c_basic (name, geom) VALUES ('a', ST_SetSRID(ST_MakePoint(139.7, 35.6), 4326)) RETURNING length(kz_uid) AS uid_length; RESET ROLE`) as any)[1].rows
        const log = await runSplit(createPlan("c_log", { table_mode: "append", geometry: { type: "column", geom_type: "linestring", multi: true } }))
        await admin.query("REFRESH MATERIALIZED VIEW CONCURRENTLY golden_i.c_log_live")
        return {
            "create (column alias, display name, group, points in 4326)": { ...basic, table: await created("c_basic"), inserted },
            "create with append (_live, MultiLineString, REFRESH CONCURRENTLY works)": { ...log, table: await created("c_log"), live: await created("c_log_live") },
            "multi polygon, 6677": await runSplit(createPlan("c_poly", { geometry: { type: "column", geom_type: "polygon", multi: true, srid: 6677, column: "shape" } }))
                .then(async r => ({ ...r, table: (await created("c_poly")).columns })),
            "mixed (multi is ignored)": await runSplit(createPlan("c_mixed", { geometry: { type: "column", geom_type: "geometry", multi: true } }))
                .then(async r => ({ ...r, table: (await created("c_mixed")).columns })),
            "no columns, no geometry (kz_uid only)": await runSplit(createPlan("c_empty", { columns: [], geometry: { type: "none" } }))
                .then(async r => ({ ...r, table: await created("c_empty") })),
            "record of a copied structure (from of properties.created)": await runSplit(createPlan("c_copy", { copied_from: srcUid, geometry: { type: "none" } }))
                .then(async r => ({ ...r, created: (await created("c_copy")).info.map(i => i.properties?.created && { ...i.properties.created, from: i.properties.created.from === srcUid ? "<split_src>" : i.properties.created.from }) })),
            "the same name (table_exists at acceptance)": await runSplit(createPlan("c_basic")),
            "no CREATE on the schema (403 at acceptance)": await runSplit(createPlan("c_reader"), READER_USER),
            "an SRID unknown to PostGIS (unknown_srid; nothing is created)": await runSplit(createPlan("c_nosrid", { geometry: { type: "column", geom_type: "point", srid: 999999 } }))
                .then(async r => ({ ...r, "no table": (await admin.query("SELECT to_regclass('golden_i.c_nosrid') IS NULL AS none")).rows[0].none })),
            "validation: defaults (source, if_exists, multi, srid, column, table_mode, columns)": validate({ version: 1, kind: "create", target: { schema: "golden_i", table: "x" }, geometry: { type: "column", geom_type: "point" } }),
            // With a shape error zod does not reach superRefine (reserved names, overlaps), so they are separated
            "validation: reserved names and duplicates (including the geometry column)": validate(createPlan("x", {
                columns: [{ name: "kz_a", type: "text" }, { name: "a", type: "text" }, { name: "a", type: "integer" }, { name: "geom", type: "text" }],
            })),
            "validation: missing type, replace cannot be written": validate(createPlan("x", { target: { schema: "golden_i", table: "x", if_exists: "replace" }, columns: [{ name: "b" }] })),
            "validation: SRID 0, unknown geometry type": validate(createPlan("x", { geometry: { type: "column", geom_type: "multipoint", srid: 0 } })),
        }
    })()

    // ---- 18. type mapping when copying a structure (CreateColumnTypeOf and CreateGeometryOf in shared) ----
    result["18 type mapping of structure copy"] = Object.fromEntries([
        "text", "integer", "bigint", "smallint", "real", "double precision", "numeric", "numeric(10,2)", "boolean", "date",
        "timestamp without time zone", "timestamp(3) with time zone", "time with time zone", "json", "jsonb", "bytea",
        "character varying", "character varying(20)", "character(2)", "uuid", "integer[]", "myschema.mood", "tsvector",
        "geometry", "geometry(Point,4326)", "geometry(MultiPolygonZ,6677)", "geometry(GeometryCollection,4326)", "geometry(CircularString,4326)", "geography(Point,4326)",
    ].map(t => [t, CreateColumnTypeOf(t) ?? CreateGeometryOf(t)]))

    // ---- 13. child process (the api does not go down even if DuckDB / GDAL crashes natively) ----
    // Swap the child process entry point (IngestChildPath reads INGEST_CHILD_PATH on every call)
    const withChild = async <T>(script: string, fn: () => Promise<T>): Promise<T> => {
        process.env.INGEST_CHILD_PATH = path.join(FIXTURES, script)
        try {
            return await fn()
        } finally {
            delete process.env.INGEST_CHILD_PATH
        }
    }
    const crashed = await withChild("child_crash.mjs", () => ingest(tablePlan("child_crash", "a.csv"), text("a\n1\n")))
    const hang = await withChild("child_hang.mjs", async () => {
        const res = await post(WRITER_USER, tablePlan("child_hang", "a.csv"), text("a\n1\n"))
        const id: string = res.body.rows[0].import_id
        await waitFor(id, "running")
        await call("delete_index", WRITER_USER, [id])
        return { result: (await settle(id)).status, history: await history(id) }
    })
    result["13 child process"] = {
        "the child dies with SIGBUS (read_crashed; the api does not die)": crashed,
        "cancelling while the child hangs (SIGKILL)": hang,
        "imports still work afterwards": (await ingest(tablePlan("after_child", "a.csv"), text("a\n1\n"))).status,
    }

    // ---- 16. date and time format (columns[].date_format) ----
    // The base date is the time of the run, so the year and today of the import day are <year> and <today>, and now is checked only for shape and range. yy uses values (99, 20) that do not change until 2099.
    // The era table and the AM/PM words belong to the language pack ja_jp. In the core golden (a build without packs), era, AM and PM formats give plugin_required or non-matching values.
    // The golden for builds with ja_jp is in the pack repository (plugins/all_jp/test/golden/imports.golden.json).
    result["16 date formats"] = await (async () => {
        const { DateFormatBaseOf } = await import("kazamap-shared/ingest/date_format")
        const before = DateFormatBaseOf()
        const dateCsv = (rows: string[]) => text(`id,v\n${rows.map((r, i) => `${i + 1},"${r}"`).join("\n")}\n`)
        const run = async (table: string, rows: string[], column: Record<string, unknown>) => {
            const r = await ingest(tablePlan(table, `${table}.csv`, {
                columns: [{ source: "id", name: "id", type: "integer" }, { source: "v", name: "v", ...column }],
            }), dateCsv(rows))
            // What was not accepted (era formats in a build without packs give a 400 plugin_required) keeps its response
            if (r.accepted) { return { accepted: r.accepted } }
            if (r.status !== "succeeded") { return { status: r.status, error: r.error } }
            const after = DateFormatBaseOf()
            const mask = (v: unknown) => {
                if (typeof v !== "string") { return v }
                // now: between the times before and after the import (in seconds)
                const m = /^(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2})/.exec(v)
                if (column.date_format && (column.date_format as any).unmatched === "now" && m && m[1].replace("T", " ") >= before.now && m[1].replace("T", " ") <= after.now) { return `<now>${v.slice(m[1].length)}` }
                return v.replaceAll(before.today, "<today>").replace(new RegExp(`^${before.today.slice(0, 4)}-`), "<year>-")
            }
            return {
                type: r.table?.columns.find((c: any) => c.name === "v")?.type,
                rows: Object.fromEntries((r.table?.rows ?? []).map((x: any, i: number) => [rows[i], mask(x.v)])),
            }
        }
        const plan16 = (column: Record<string, unknown>) => {
            const r = ParseImportPlan(tablePlan("t", "t.csv", { columns: [{ source: "v", name: "v", ...column }] }))
            return r.ok ? { ok: true, date_format: r.plan.kind === "table" ? r.plan.columns?.[0].date_format : null } : { ok: false, issues: r.issues }
        }
        return {
            "format without a year, fixed year": await run("df_year", ["4月1日", "12月31日", "2月29日"], { type: "date", date_format: { patterns: ["M月d日"], year: 2024 } }),
            "format without a year, year of the import day": await run("df_year_import", ["4月1日"], { type: "date", date_format: { patterns: ["M月d日"], year: "import" } }),
            "2-digit year (the past 100 years from the import day)": await run("df_yy", ["99年4月1日", "20年12月1日"], { type: "date", date_format: { patterns: ["yy年M月d日"] } }),
            "digits without separators, full-width and hyphen variants, spaces, trailing characters": await run("df_digits", ["20230401", "２０２３－４－１", "2023 / 4 / 1", "2023/4/1(土)"], {
                type: "date", date_format: { patterns: ["yyyyMMdd", "yyyy-M-d", "yyyy/M/d"] },
            }),
            "multiple formats (the longest match wins), timestamp": await run("df_multi", ["2023/4/1", "2023/4/1 10:30", "2023/4/1 9:05:07.25"], {
                type: "timestamp", date_format: { patterns: ["yyyy/M/d", "yyyy/M/d H:mm", "yyyy/M/d H:mm:ss.SS"] },
            }),
            "AM and PM": await run("df_ampm", ["2023/4/1 12:05 AM", "2023/4/1 1:05 pm"], { type: "timestamp", date_format: { patterns: ["yyyy/M/d h:mm a"] } }),
            "timestamptz: time zone of the value and timezone of the column": await run("df_tz", ["2023-04-01T10:30:00+09:00", "2023-04-01T01:30:00Z", "2023-04-01 10:30"], {
                type: "timestamptz", timezone: "Asia/Tokyo", date_format: { patterns: ["yyyy-MM-dd'T'HH:mm:ssXXX", "yyyy-MM-dd HH:mm"] },
            }),
            "time": await run("df_time", ["13時5分", "9時30分頃"], { type: "time", date_format: { patterns: ["H時m分"] } }),
            "combined with pre-normalization (half_width, hyphen)": await run("df_pre", ["２０２３ー４ー１"], { type: "date", normalize: ["half_width", "hyphen"], date_format: { patterns: ["yyyy-M-d"] } }),
            "unmatched value: error (default; fails showing the column name and value)": await run("df_error", ["2023/4/1", "2023/2/29", "不明"], { type: "date", date_format: { patterns: ["yyyy/M/d"] } }),
            "unmatched value: null (a nonexistent date, month 13, middle of digits; empty stays NULL)": await run("df_null", ["2023/2/29", "2023/13/1", "2023/4/123", "", "2024/2/29"], {
                type: "date", date_format: { patterns: ["yyyy/M/d"], unmatched: "null" },
            }),
            "unmatched value: today": await run("df_today", ["不明", "2023/4/1"], { type: "timestamp", date_format: { patterns: ["yyyy/M/d"], unmatched: "today" } }),
            "unmatched value: now": await run("df_now", ["不明"], { type: "timestamp", date_format: { patterns: ["yyyy/M/d"], unmatched: "now" } }),
            // Columns whose source value is already a date type (Parquet DATE; CSV imports read everything as text) get no format. Even a non-matching format does not fail.
            "the format is not applied if the source value is a date type": await ingest(tablePlan("df_typed", "dates.parquet", {
                format: "parquet", columns: [{ source: "id", name: "id", type: "integer" }, { source: "v", name: "v", type: "date", date_format: { patterns: ["yyyy/M/d"] } }],
            }), generated["dates.parquet"]).then(r => r.status === "succeeded" ? { rows: (r.table?.rows ?? []).map((x: any) => x.v) } : { status: r.status, error: r.error }),
            "unmatched value: fixed value": await run("df_fixed", ["不明"], { type: "date", date_format: { patterns: ["yyyy/M/d"], unmatched: { value: "1900-01-01" } } }),
            // Eras (ja_jp eras): g, gg, ggg, first year, upper/lower case, validation at the switch dates (out of range does not match)
            "era: g, gg, ggg and the first year": await run("df_era", ["令和5年4月1日", "令和元年5月1日", "平成元年1月8日", "令5年4月1日", "R5.4.1", "r5.4.1", "H31/4/30", "S64-1-7", "明治45年7月29日", "大正元年7月30日"], {
                type: "date", date_format: { patterns: ["ggge年M月d日", "gge年M月d日", "ge.M.d", "ge/M/d", "ge-M-d"] },
            }),
            "era: validation at the changeover (by day; outside the range does not match -> null)": await run("df_era_switch", [
                "平成31年4月30日", "平成31年5月1日", "令和元年4月30日", "令和元年5月1日", "昭和64年1月7日", "昭和64年1月8日", "平成元年1月7日", "平成32年3月31日", "明治元年1月1日", "令和0年5月1日",
            ], { type: "date", date_format: { patterns: ["ggge年M月d日"], unmatched: "null" } }),
            // Month-only and year-only formats are checked by month and year units (up to the start month/year of the next era). Checking both together would let a value that fails in the month format
            // be read by the year format (Heisei 31 June -> 2019-01-01), so they are checked separately.
            "era: validation at the changeover (by month)": await run("df_era_month", ["平成31年4月", "平成31年5月", "平成31年6月", "令和元年4月", "令和元年5月"], {
                type: "date", date_format: { patterns: ["ggge年M月"], unmatched: "null" },
            }),
            "era: validation at the changeover (by year)": await run("df_era_year", ["平成31年", "平成32年", "昭和64年", "昭和65年", "令和元年"], {
                type: "date", date_format: { patterns: ["ggge年"], unmatched: "null" },
            }),
            "era: outside the range fails with error (a date after the era ended)": await run("df_era_error", ["令和5年4月1日", "平成32年3月31日"], { type: "date", date_format: { patterns: ["ggge年M月d日"] } }),
            "era with time, AM and PM (words of ja_jp)": await run("df_era_time", ["令和5年4月1日 午前0時5分", "令和5年4月1日 午後1時5分", "2023/4/1 午後12:30", "2023/4/1 午前12:30"], {
                type: "timestamp", date_format: { patterns: ["ggge年M月d日 ah時m分", "yyyy/M/d ah:mm"] },
            }),
            "validation": {
                "defaults (unmatched and year stay omitted)": plan16({ type: "date", date_format: { patterns: ["yyyy/M/d"] } }),
                "no type (not_applicable)": plan16({ date_format: { patterns: ["yyyy/M/d"] } }),
                "type text (not_applicable)": plan16({ type: "text", date_format: { patterns: ["yyyy/M/d"] } }),
                "together with normalize (not_applicable)": plan16({ type: "date", normalize: ["number"], date_format: { patterns: ["yyyy/M/d"] } }),
                "no patterns, 9 patterns": [plan16({ type: "date", date_format: { patterns: [] } }), plan16({ type: "date", date_format: { patterns: Array(9).fill("yyyy/M/d") } })],
                "wrong patterns (unknown symbol, digits, unclosed ')": plan16({ type: "date", date_format: { patterns: ["yyyy/M/d Q", "yyy/M/d", "yyyy'年"] } }),
                "no year in the pattern and no year option": plan16({ type: "date", date_format: { patterns: ["yyyy/M/d", "M月d日"] } }),
                "era (accepted because the ja_jp table exists; plugin_required in a build without the pack)": plan16({ type: "date", date_format: { patterns: ["ggge年M月d日"] } }),
                "time column without an hour, today": plan16({ type: "time", date_format: { patterns: ["m分"], unmatched: "today" } }),
                "the shape of the fixed value differs from the type": [
                    plan16({ type: "date", date_format: { patterns: ["yyyy/M/d"], unmatched: { value: "2023/4/1" } } }),
                    plan16({ type: "timestamptz", date_format: { patterns: ["yyyy/M/d"], unmatched: { value: "2023-04-01 10:30:00+09:00" } } }),
                ],
                "NUL, too long pattern, range of year": plan16({ type: "date", date_format: { patterns: ["yyyy\0", "y".repeat(65)], year: 0 } }),
            },
        }
    })()

    // ---- 12. DDL (building identifiers; does not touch the DB) ----
    const ddlPlan = (ParseImportPlan(tablePlan('a"b', "a.csv", { target: { schema: 'sc"h', table: 'a"b' }, table_mode: "append" })) as any).plan
    result["12 building DDL"] = BuildImportDdl(ddlPlan, {
        columns: [{ name: 'x"; DROP TABLE t; --', type: "text" }, { name: "名前", type: "integer" }],
        geometry: { column: "geom", geomType: "PointZ", srid: 6677 },
    }, "postgis").create.concat(BuildImportDdl(ddlPlan, { columns: [{ name: "a", type: "text" }], geometry: null }, null).after)
} finally {
    await CloseIngestQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.imports`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
