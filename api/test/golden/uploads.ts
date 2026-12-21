// Golden test for resumable uploads (tus) and the server preview.
//
// - Runs tus (POST / HEAD / PATCH / DELETE) over real HTTP (express with the uploads of service/imports.ts; authentication is swapped by a header):
//   create, resume position, offset mismatch, limits, ownership (404 for other users), per-user limit, cancel
// - Server preview (FileGDB): before the upload finishes, layer list, first rows (parquet re-read with DuckDB), missing layer, two .gdb
// - JSON POST /imports (upload_id): another user's id, an upload in progress, import (success), the second use of the same id, upload_id in a URL Plan
// - Cutting from a zip and sending (uploads): re-reading the cut zip, ZIP64 EOCD, a table spanning two entries, shapes that are not accepted, the first is not used if the second is unusable
// - Helper hints (hints): per-input counts, overall extent, scattered points, unreadable inputs, ownership, shapes that are not accepted
// - One uploaded file used by several Plans (upload_uses): remaining count, Plans that fail are not counted, two at once, deleted when used up
// - Cleanup (expired uploads)
//
//   cd api && npx tsx test/golden/uploads.ts

import "ansuko/plugins/prototype"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import bodyParser from "body-parser"
import express from "express"
import { unzipSync, zipSync } from "fflate"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "uploads.golden.json")
const UPLOAD_MAX_BYTES = 512 * 1024

setupConfig({ import: { concurrency: 1, default_schema: "golden_u", upload: { max_bytes: UPLOAD_MAX_BYTES, ttl_hours: 1 } } })
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
const TEMP_ROOT = mkdtempSync(path.join(tmpdir(), "kazamap-golden-upload-"))
process.env.INGEST_TEMP_DIR = TEMP_ROOT

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue } = await import("@src/manager/ingest/queue")
const { CleanupUploads, UploadDir, UPLOADS_PER_USER_MAX } = await import("@src/manager/ingest/upload")
const { OpenIngestDuckDB } = await import("@src/manager/ingest/duckdb")
const { InputEntries, ReadZipDirectoryAt, ZipSubsetLayout } = await import("kazamap-shared/ingest/zip")
const { IMPORT_HINT_INPUTS_MAX } = await import("kazamap-shared/types/import")
type ZipEntry = import("kazamap-shared/ingest/zip").ZipEntry

const WRITER = "golden_u_writer"
const ROLES = [WRITER, "golden_u_owner"]
const OTHER_USER_UID = "GOLD-TEST-USER-0002"

const CLEANUP_SQL = "DROP SCHEMA IF EXISTS golden_u CASCADE;"
const SETUP_SQL = `
CREATE SCHEMA golden_u AUTHORIZATION golden_u_owner;
GRANT USAGE, CREATE ON SCHEMA golden_u TO ${WRITER};
GRANT ${WRITER} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
TRUNCATE ${SYSTEM_SCHEMA}.imports;
`

type User = { uid: string, role: string, pgRole: string | null }
const USERS: Record<string, User> = {
    writer: { uid: TEST_USER_UID, role: "user", pgRole: WRITER },
    other: { uid: OTHER_USER_UID, role: "user", pgRole: WRITER },
}

// ------------------------------------------------------------------ HTTP (stands in for the router: hands /imports/uploads/... to uploads)

const app = express()
app.use("/imports", bodyParser.json({ limit: "1mb" }))
app.use(async (req, res) => {
    (req as any).userInfo = { user: USERS[String(req.header("x-golden-user"))] }
    const [service, name, ...rest] = req.path.split("/").filter(Boolean)
    const imports = Services.imports
    if (service !== "imports") { return res.status(404).end() }
    if (name === "uploads") {
        const def = imports[`${req.method.toLowerCase()}_uploads`] as [Function, unknown] | undefined
        if (!def) { return res.status(404).end() }
        await def[0]({ path: rest, data: req.body, response: res }, req)
        return
    }
    // POST /imports (JSON) and GET /imports/:id
    const def = imports[`${req.method.toLowerCase()}_index`] as [Function, unknown]
    const out = await def[0]({ path: name ? [name, ...rest] : [], data: req.body, queryString: {} }, req)
    res.status(out.statusCode ?? 200).set(out.headers ?? {}).send(out.body)
})
const httpServer = http.createServer(app)
await new Promise<void>(resolve => httpServer.listen(0, "127.0.0.1", resolve))
const BASE = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}`

const TUS = { "Tus-Resumable": "1.0.0" }
const b64 = (s: string) => Buffer.from(s).toString("base64")

const request = async (method: string, url: string, user: string | null, headers: Record<string, string> = {}, body?: Buffer | string) => {
    const res = await fetch(url.startsWith("http") ? url : `${BASE}${url}`, {
        method,
        headers: { ...(user ? { "x-golden-user": user } : {}), ...headers },
        ...(body !== undefined ? { body } : {}),
    })
    return res
}

/** Creates via tus. On success returns the id (the last part of Location). */
const create = async (user: string, size: number | null, filename = "stations_gdb.zip", headers: Record<string, string> = TUS) => {
    const res = await request("POST", "/imports/uploads", user, {
        ...headers,
        ...(size !== null ? { "Upload-Length": String(size) } : { "Upload-Defer-Length": "1" }),
        "Upload-Metadata": `filename ${b64(filename)},kz_user ${b64("SOMEONE-ELSE-000001")}`,
    })
    const location = res.headers.get("location")
    return { status: res.status, location: location?.replace(/[0-9A-Z-]{19}$/, "<id>") ?? null, id: location?.split("/").pop() ?? null }
}

const head = async (user: string, id: string) => {
    const res = await request("HEAD", `/imports/uploads/${id}`, user, TUS)
    return { status: res.status, offset: sizeName(res.headers.get("upload-offset")), length: sizeName(res.headers.get("upload-length")) }
}

const patch = async (user: string, id: string, offset: number, chunk: Buffer) => {
    const res = await request("PATCH", `/imports/uploads/${id}`, user, { ...TUS, "Upload-Offset": String(offset), "Content-Type": "application/offset+octet-stream" }, chunk)
    return { status: res.status, offset: sizeName(res.headers.get("upload-offset")) }
}

const postJson = async (user: string, url: string, body: unknown) => {
    const res = await request("POST", url, user, { "Content-Type": "application/json" }, JSON.stringify(body))
    const type = res.headers.get("content-type") ?? ""
    const data = type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer())
    return { status: res.status, type: type.split(";")[0], data, entry: res.headers.get("x-import-entry") }
}

const errorOf = (r: { status: number, data: any }) => ({ status: r.status, reason: r.data?.reason ?? null, ...(r.data?.message ? { message: r.data.message } : {}) })

/** Files in the storage (ids are hidden). */
const listed = () => existsSync(UploadDir()) ? readdirSync(UploadDir()).map(n => n.replace(/[0-9A-Z-]{19}/, "<id>")).sort() : []

// ------------------------------------------------------------------ Fixture (a FileGDB zip, built the same way as imports.ts)

const GEN = mkdtempSync(path.join(tmpdir(), "kazamap-golden-upload-gen-"))
const gen = await OpenIngestDuckDB()
await gen.connection.run(`COPY (SELECT name, n, ST_Point(x, y) AS geom FROM (VALUES ('Tokyo', 1, -5000.0, -35000.0), ('Shinjuku', 2, -12000.0, -33000.0), ('Shinagawa', 3, -8000.0, -42000.0)) t(name, n, x, y))
    TO '${path.join(GEN, "stations.gdb")}' WITH (FORMAT GDAL, DRIVER 'OpenFileGDB', SRS 'EPSG:6677', GEOMETRY_TYPE 'POINT', LAYER_NAME 'stations')`)
gen.connection.closeSync()
gen.instance.closeSync()
const gdbFiles = readdirSync(path.join(GEN, "stations.gdb")).sort().map(f => [f, new Uint8Array(readFileSync(path.join(GEN, "stations.gdb", f)))] as const)
const inDir = (dir: string) => Object.fromEntries(gdbFiles.map(([f, b]) => [`${dir}${f}`, b]))
const GDB_ZIP = Buffer.from(zipSync(inDir("stations.gdb/")))
const TWO_GDB_ZIP = Buffer.from(zipSync({ ...inDir("a/first.gdb/"), ...inDir("b/second.gdb/") }))
/** A FileGDB changes size a little each time it is built (a time is embedded), so the size is named instead. */
const HALF = Math.floor(GDB_ZIP.length / 2)
const sizeName = (v: string | number | null) => v === null ? null
    : ({ [String(GDB_ZIP.length)]: "<size>", [String(HALF)]: "<half>" } as Record<string, string>)[String(v)] ?? String(v)

/** Uploads and finishes (two chunks). */
const uploadAll = async (user: string, data: Buffer, filename: string) => {
    const { id } = await create(user, data.length, filename)
    const half = Math.floor(data.length / 2)
    await patch(user, id!, 0, data.subarray(0, half))
    await patch(user, id!, half, data.subarray(half))
    return id!
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

const plan = (patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "table",
    format: "filegdb",
    source: { type: "upload", filename: "stations_gdb.zip" },
    target: { schema: "golden_u", table: "stations" },
    geometry: { type: "native" },
    ...patch,
})

const settle = async (importId: string) => {
    for (let i = 0; i < 400; i++) {
        const res = await request("GET", `/imports/${importId}`, "writer")
        const row = (await res.json()).rows[0]
        if (["succeeded", "failed", "canceled"].includes(row.status)) { return row }
        await new Promise(r => setTimeout(r, 50))
    }
    throw new Error(`import did not finish: ${importId}`)
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. tus ----
    const noTus = await create("writer", GDB_ZIP.length, "x.zip", {})
    const deferred = await create("writer", null)
    const tooLarge = await create("writer", UPLOAD_MAX_BYTES + 1)
    const created = await create("writer", GDB_ZIP.length)
    const id = created.id!
    const half = HALF
    const tus: Record<string, unknown> = {
        "no Tus-Resumable -> 412": noTus.status,
        "no Upload-Length (deferred) -> 400": deferred.status,
        "over the limit -> 413": tooLarge.status,
        "create (Location is relative to the create URL)": { status: created.status, location: created.location },
        "resume offset (owner)": await head("writer", id),
        "resume offset (another user) -> 404": await head("other", id),
        "send the rest (another user) -> 404": await patch("other", id, 0, GDB_ZIP.subarray(0, half)),
        "first half": await patch("writer", id, 0, GDB_ZIP.subarray(0, half)),
        "offset mismatch -> 409": await patch("writer", id, 0, GDB_ZIP.subarray(0, 10)),
        "resume offset midway": await head("writer", id),
    }
    // Preview and import before the upload finishes.
    tus["preview before the upload finishes -> upload_incomplete"] = errorOf(await postJson("writer", `/imports/uploads/${id}/inspect`, { format: "filegdb" }))
    const incomplete = errorOf(await postJson("writer", "/imports", { plan: plan(), upload_id: id }))
    tus["import before the upload finishes -> upload_incomplete"] = { ...incomplete, message: incomplete.message?.replace(`${HALF} / ${GDB_ZIP.length}`, "<half> / <size>") }
    tus["second half"] = await patch("writer", id, half, GDB_ZIP.subarray(half))
    tus["resume offset after finishing"] = await head("writer", id)
    tus["storage (data and info; kz_user is added by the server)"] = {
        files: listed(),
        metadata: JSON.parse(readFileSync(path.join(UploadDir(), `${id}.json`), "utf8")).metadata,
    }
    result["01 tus"] = tus

    // ---- 2. Server preview ----
    const inspected = await postJson("writer", `/imports/uploads/${id}/inspect`, { format: "filegdb" })
    const rows = await postJson("writer", `/imports/uploads/${id}/preview`, { format: "filegdb", layer: "stations" })
    // Re-read the returned parquet with DuckDB (same way as the browser's read_parquet).
    const check = await OpenIngestDuckDB()
    const parquetPath = path.join(GEN, "preview.parquet")
    writeFileSync(parquetPath, rows.data as Buffer)
    const described = (await check.connection.runAndReadAll(`DESCRIBE SELECT * FROM read_parquet('${parquetPath}')`)).getRowObjectsJS()
        .map(r => `${r.column_name} ${r.column_type}`)
    const values = (await check.connection.runAndReadAll(`SELECT name, n, ST_AsText(SHAPE) AS wkt FROM read_parquet('${parquetPath}') ORDER BY n`)).getRowObjectsJS()
    check.connection.closeSync()
    check.instance.closeSync()
    const twoId = await uploadAll("writer", TWO_GDB_ZIP, "two_gdb.zip")
    result["02 server preview"] = {
        "layer list": { status: inspected.status, data: inspected.data.rows?.[0] ?? inspected.data },
        "another user -> 404": errorOf(await postJson("other", `/imports/uploads/${id}/inspect`, { format: "filegdb" })),
        "first rows (GeoParquet)": { status: rows.status, type: rows.type, entry: rows.entry, columns: described, rows: values },
        "missing layer -> layer_not_found": errorOf(await postJson("writer", `/imports/uploads/${id}/preview`, { format: "filegdb", layer: "nothing" })),
        "system table -> layer_not_found": errorOf(await postJson("writer", `/imports/uploads/${id}/preview`, { format: "filegdb", layer: "GDB_Items" })),
        "format not previewed on the server -> invalid_request": errorOf(await postJson("writer", `/imports/uploads/${id}/inspect`, { format: "csv" })),
        "missing id -> upload_not_found": errorOf(await postJson("writer", "/imports/uploads/AAAA-AAAA-AAAA-AAAA/inspect", { format: "filegdb" })),
        ".gdb x2 (none given) -> candidates only": (await postJson("writer", `/imports/uploads/${twoId}/inspect`, { format: "filegdb" })).data.rows[0],
        ".gdb x2 (none given): first rows -> ambiguous_entry": errorOf(await postJson("writer", `/imports/uploads/${twoId}/preview`, { format: "filegdb" })),
        ".gdb x2 (chosen by entry)": (await postJson("writer", `/imports/uploads/${twoId}/inspect`, { format: "filegdb", entry: "b/second.gdb" })).data.rows[0],
        "work directory (the extracted .gdb is reused)": listed(),
    }

    // ---- 3. JSON POST /imports ----
    const accepted = await postJson("writer", "/imports", { plan: plan(), upload_id: id })
    const importId = accepted.data.rows?.[0]?.import_id
    const done = importId ? await settle(importId) : null
    const table = done?.status === "succeeded"
        ? (await admin.query("SELECT name, n, ST_AsText(geom) AS wkt, ST_SRID(geom) AS srid FROM golden_u.stations ORDER BY n")).rows
        : null
    result["03 JSON POST /imports"] = {
        "another user's upload_id -> upload_not_found": errorOf(await postJson("other", "/imports", { plan: plan({ target: { schema: "golden_u", table: "other_t" } }), upload_id: id })),
        "malformed upload_id -> invalid_request": errorOf(await postJson("writer", "/imports", { plan: plan(), upload_id: "../etc" })),
        "no upload_id -> missing_file": errorOf(await postJson("writer", "/imports", { plan: plan({ target: { schema: "golden_u", table: "nofile" } }) })),
        "upload_id on a URL Plan -> invalid_request": errorOf(await postJson("writer", "/imports", {
            plan: plan({ source: { type: "url", url: "https://example.jp/a.zip" }, target: { schema: "golden_u", table: "from_url" } }), upload_id: id,
        })),
        "intake": { status: accepted.status },
        "import": done && { status: done.status, row_count: done.row_count, source_name: done.source_name, source_size: sizeName(done.source_size), error: done.error },
        "table": table,
        "second use of the same upload_id -> upload_not_found": errorOf(await postJson("writer", "/imports", { plan: plan({ target: { schema: "golden_u", table: "again" } }), upload_id: id })),
        "storage (imported uploads are removed)": listed(),
    }

    // ---- 3b. Reusing one upload in several Plans (upload_uses) ----
    const sharedId = await uploadAll("writer", GDB_ZIP, "stations_gdb.zip")
    const usesLeft = () => {
        const p = path.join(UploadDir(), `${sharedId}.json`)
        return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).metadata?.kz_uses ?? null : "(gone)"
    }
    const target = (table: string) => plan({ target: { schema: "golden_u", table } })
    const first = await postJson("writer", "/imports", { plan: target("shared_a"), upload_id: sharedId, upload_uses: 3 })
    const afterFirst = usesLeft()
    const invalidPlan = errorOf(await postJson("writer", "/imports", { plan: target(""), upload_id: sharedId }))
    const afterInvalid = usesLeft()
    // The remaining two at once (reads and writes of the remaining count must not overlap). The second upload_uses is not looked at.
    const pair = await Promise.all([
        postJson("writer", "/imports", { plan: target("shared_b"), upload_id: sharedId, upload_uses: 9 }),
        postJson("writer", "/imports", { plan: target("shared_c"), upload_id: sharedId }),
    ])
    const sharedDone = await Promise.all([first, ...pair].map(r => r.data.rows?.[0]?.import_id).map(i => i ? settle(i) : null))
    const sharedCounts = await Promise.all(["shared_a", "shared_b", "shared_c"].map(async t =>
        [t, (await admin.query(`SELECT count(*)::int AS n FROM golden_u.${t}`).catch(() => ({ rows: [{ n: null }] }))).rows[0].n] as const))
    result["03b one upload shared by several Plans"] = {
        "first (upload_uses: 3)": { status: first.status, remaining: afterFirst },
        "Plan rejected -> not counted": { ...invalidPlan, remaining: afterInvalid },
        "second and third (concurrent)": { status: pair.map(r => r.status), remaining: usesLeft() },
        "import": sharedDone.map(d => d && { status: d.status, row_count: d.row_count, source_size: sizeName(d.source_size), error: d.error }),
        "table row counts": Object.fromEntries(sharedCounts),
        "after use is exhausted -> upload_not_found": errorOf(await postJson("writer", "/imports", { plan: target("shared_d"), upload_id: sharedId })),
        "upload_uses out of range -> invalid_request": (await postJson("writer", "/imports", { plan: target("shared_e"), upload_id: sharedId, upload_uses: 0 })).status,
        "upload_uses on a URL Plan -> invalid_request": errorOf(await postJson("writer", "/imports", {
            plan: plan({ source: { type: "url", url: "https://example.jp/a.zip" }, target: { schema: "golden_u", table: "from_url" } }), upload_uses: 2,
        })),
        "storage (exhausted uploads are removed)": listed(),
    }

    // ---- 3c. Cutting from a zip and sending ----
    // The source zip: two Shapefiles (shp/a, shp/b), two CSVs (stored and deflate), and an explanatory .txt. The web UI cuts out only the entries the selected inputs need (InputEntries)
    // with ZipSubsetLayout and sends them (copied still compressed).
    const shpGen = await OpenIngestDuckDB()
    mkdirSync(path.join(GEN, "shp"), { recursive: true })
    for (const [name, rowsSql] of [["a", "('Tokyo', 1, -5000.0, -35000.0), ('Shinjuku', 2, -12000.0, -33000.0)"], ["b", "('Shinagawa', 3, -8000.0, -42000.0)"]] as const) {
        await shpGen.connection.run(`COPY (SELECT name, n, ST_Point(x, y) AS geom FROM (VALUES ${rowsSql}) t(name, n, x, y))
            TO '${path.join(GEN, "shp", `${name}.shp`)}' WITH (FORMAT GDAL, DRIVER 'ESRI Shapefile', SRS 'EPSG:6677', LAYER_CREATION_OPTIONS 'ENCODING=UTF-8')`)
    }
    shpGen.connection.closeSync()
    shpGen.instance.closeSync()
    const shpFiles = Object.fromEntries(readdirSync(path.join(GEN, "shp")).sort().map(f => [`shp/${f}`, new Uint8Array(readFileSync(path.join(GEN, "shp", f)))]))
    const ORIGINAL = Buffer.from(zipSync({
        ...shpFiles,
        "data/a.csv": [new TextEncoder().encode("name,n\nTokyo,1\nShinjuku,2\n"), { level: 0 }],
        "data/b.csv": new TextEncoder().encode("name,n\nShinagawa,3\n"),
        "readme.txt": new TextEncoder().encode("readme\n".repeat(200)),
    }))
    const readAtOf = (buf: Buffer) => async (position: number, length: number) => new Uint8Array(buf.subarray(position, position + length))
    const originalEntries = await ReadZipDirectoryAt(readAtOf(ORIGINAL), ORIGINAL.length)
    const originalPaths = originalEntries.flatMap(e => e.path ?? [])
    /** A zip of only the entries the selected inputs need (built the same way as the web UI's ImportUploadSet). */
    const cut = async (source: Buffer, entries: ZipEntry[]) => {
        const { parts, size } = await ZipSubsetLayout(readAtOf(source), entries)
        const out = Buffer.concat(parts.map(p => p instanceof Uint8Array ? p : source.subarray(p.start, p.end)))
        return { out, size }
    }
    const pick = (inputs: [string, string][]) => {
        const wanted = new Set(inputs.flatMap(([format, input]) => InputEntries(format as "shapefile", originalPaths, input)))
        return originalEntries.filter(e => e.path !== null && wanted.has(e.path))
    }
    const shpA = await cut(ORIGINAL, pick([["shapefile", "shp/a.shp"]]))
    const shpB = await cut(ORIGINAL, pick([["shapefile", "shp/b.shp"]]))
    const csvBoth = await cut(ORIGINAL, pick([["csv", "data/a.csv"], ["csv", "data/b.csv"]]))
    // Re-read the cut zip: the api's listing (same reading as ReadZipDirectory), and the contents extracted with fflate equal the original.
    const reread = async (z: { out: Buffer, size: number }) => {
        const entries = await ReadZipDirectoryAt(readAtOf(z.out), z.out.length)
        const unzipped = unzipSync(new Uint8Array(z.out))
        const original = unzipSync(new Uint8Array(ORIGINAL))
        return {
            "size matches": z.size === z.out.length,
            entries: entries.map(e => `${e.path} (${e.method === 0 ? "stored" : "deflate"})`),
            "content equals the original": Object.entries(unzipped).every(([name, bytes]) => Buffer.from(bytes).equals(Buffer.from(original[name]))),
            "CRC equals the original": entries.every(e => e.crc32 === originalEntries.find(o => o.path === e.path)?.crc32),
        }
    }
    // ZIP64 EOCD (more than 65535 entries): build it by lining up 70000 entries that point at the same data, then re-read.
    const [one] = originalEntries.filter(e => e.path === "data/b.csv")
    const many64 = Array.from({ length: 70000 }, (_, i) => {
        const nameBytes = new TextEncoder().encode(`many/${String(i).padStart(5, "0")}.csv`)
        return { ...one, nameBytes, name: "", path: null }
    })
    const big = await cut(ORIGINAL, many64)
    const bigEntries = await ReadZipDirectoryAt(readAtOf(big.out), big.out.length)
    const bigCut = await cut(big.out, bigEntries.filter(e => e.path === "many/69999.csv"))
    const sizes = { original: ORIGINAL.length, shp_a: shpA.out.length, shp_b: shpB.out.length, csv: csvBoth.out.length }
    const shpAId = await uploadAll("writer", shpA.out, "parts.zip")
    const shpBId = await uploadAll("writer", shpB.out, "parts.zip")
    const csvId = await uploadAll("writer", csvBoth.out, "parts.zip")
    const shpPlan = (table: string, entries = ["shp/a.shp", "shp/b.shp"]) => plan({
        format: "shapefile", source: { type: "upload", filename: "parts.zip", entries }, target: { schema: "golden_u", table },
    })
    const csvPlan = (table: string) => plan({
        format: "csv", source: { type: "upload", filename: "parts.zip", entries: ["data/a.csv", "data/b.csv"] }, target: { schema: "golden_u", table },
        geometry: { type: "none" },
    })
    const usesOf = (uploadId: string) => {
        const p = path.join(UploadDir(), `${uploadId}.json`)
        return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")).metadata?.kz_uses ?? "(not recorded = 1 use)" : "(gone)"
    }
    const rejected = {
        "uploads together with upload_id -> invalid_request": errorOf(await postJson("writer", "/imports", { plan: shpPlan("cut_x"), upload_id: shpAId, uploads: [{ id: shpBId }] })),
        "the same id twice -> invalid_request": errorOf(await postJson("writer", "/imports", { plan: shpPlan("cut_x"), uploads: [{ id: shpAId }, { id: shpAId }] })),
        "two uploads for a Plan that entry cannot resolve (FileGDB) -> invalid_request": errorOf(await postJson("writer", "/imports", { plan: plan({ target: { schema: "golden_u", table: "cut_x" } }), uploads: [{ id: shpAId }, { id: shpBId }] })),
        "uploads on a URL Plan -> invalid_request": errorOf(await postJson("writer", "/imports", {
            plan: plan({ source: { type: "url", url: "https://example.jp/a.zip" }, target: { schema: "golden_u", table: "from_url" } }), uploads: [{ id: shpAId }],
        })),
    }
    // The second belongs to another user or is missing -> the first is not used (the remaining count also stays).
    const otherShp = await uploadAll("other", shpB.out, "parts.zip")
    const partial = errorOf(await postJson("writer", "/imports", { plan: shpPlan("cut_x"), uploads: [{ id: shpAId, uses: 2 }, { id: otherShp }] }))
    const afterPartial = { a: usesOf(shpAId), temp_dirs: readdirSync(TEMP_ROOT).filter(n => n !== "uploads").length }
    await request("DELETE", `/imports/uploads/${otherShp}`, "other", TUS)
    // A Plan input that is in no upload -> invalid_request (400) at intake. The uploads' remaining counts do not change (this used to be read_failed in the job).
    const missing = errorOf(await postJson("writer", "/imports", { plan: shpPlan("cut_x", ["shp/a.shp", "shp/zzz.shp"]), uploads: [{ id: shpAId, uses: 2 }, { id: shpBId }] }))
    const afterMissing = { a: usesOf(shpAId), b: usesOf(shpBId), temp_dirs: readdirSync(TEMP_ROOT).filter(n => n !== "uploads").length }
    // A table spanning two uploads (a is used by two Plans: cut_shp and cut_a).
    const both = await postJson("writer", "/imports", { plan: shpPlan("cut_shp"), uploads: [{ id: shpAId, uses: 2 }, { id: shpBId }] })
    const afterBoth = { a: usesOf(shpAId), b: usesOf(shpBId) }
    const onlyA = await postJson("writer", "/imports", { plan: shpPlan("cut_a", ["shp/a.shp"]), uploads: [{ id: shpAId }] })
    const csvAccepted = await postJson("writer", "/imports", { plan: csvPlan("cut_csv"), upload_id: csvId })
    const cutDone = await Promise.all([both, onlyA, csvAccepted].map(r => r.data.rows?.[0]?.import_id).map(i => i ? settle(i) : null))
    const tableRows = async (t: string, cols: string) => (await admin.query(`SELECT ${cols} FROM golden_u.${t} ORDER BY n`).catch(e => ({ rows: [String(e.message)] }))).rows
    result["03c cutting entries out of a zip"] = {
        "entries of the original zip": originalPaths,
        "cut zip (Shapefile a)": await reread(shpA),
        "cut zip (Shapefile b)": await reread(shpB),
        "cut zip (two CSVs)": await reread(csvBoth),
        "upload size (the cut zips are smaller than the original)": { shp_a: sizes.shp_a < sizes.original, shp_b: sizes.shp_b < sizes.original, csv: sizes.csv < sizes.original },
        "ZIP64 EOCD (70000 entries)": {
            "entries read back": bigEntries.length,
            "cut out and unzip the last entry": new TextDecoder().decode(unzipSync(new Uint8Array(bigCut.out))["many/69999.csv"]),
        },
        ...rejected,
        "second belongs to another user -> upload_not_found (the first is not used)": { ...partial, remaining: afterPartial },
        "input is in none of the uploads -> invalid_request (at intake; remaining counts unchanged)": { ...missing, remaining: afterMissing },
        "table spanning two uploads": { status: both.status, remaining: afterBoth },
        "import": cutDone.map(d => d && { status: d.status, row_count: d.row_count, error: d.error }),
        "cut_shp (a and b)": await tableRows("cut_shp", "name, n, ST_SRID(geom) AS srid"),
        "cut_a (second use of a)": await tableRows("cut_a", "name, n"),
        "cut_csv (two from one cut)": await tableRows("cut_csv", "name, n"),
        "storage (exhausted uploads are removed)": listed(),
    }

    // ---- 3d. Helper hints ----
    // Reads the finished file to the end and returns per-input counts, the overall extent and scattered points (up to IMPORT_HINT_POINTS). Unreadable inputs get error and it continues.
    const ptsCsv = ["lon,lat,name", ...Array.from({ length: 600 }, (_, i) => `${139 + i / 1000},${35 + i / 2000},p${i}`)].join("\n") + "\n"
    const HINT_ZIP = Buffer.from(zipSync({
        ...shpFiles,
        "data/pts.csv": new TextEncoder().encode(ptsCsv),
        "data/a.csv": new TextEncoder().encode("name,n\nTokyo,1\nShinjuku,2\n"),
        "geo/a.geojson": new TextEncoder().encode(JSON.stringify({ type: "FeatureCollection", features: [
            { type: "Feature", properties: { name: "line" }, geometry: { type: "LineString", coordinates: [[139.0, 35.0], [139.2, 35.4]] } },
            { type: "Feature", properties: { name: "point" }, geometry: { type: "Point", coordinates: [140.0, 36.0] } },
        ] })),
        // Crossing the antimeridian (polygons and points split at +-180).
        "geo/aleut.geojson": new TextEncoder().encode(JSON.stringify({ type: "FeatureCollection", features: [
            { type: "Feature", properties: { name: "east" }, geometry: { type: "Polygon", coordinates: [[[172, 51], [180, 51], [180, 55], [172, 55], [172, 51]]] } },
            { type: "Feature", properties: { name: "west" }, geometry: { type: "Polygon", coordinates: [[[-180, 51], [-165, 51], [-165, 55], [-180, 55], [-180, 51]]] } },
            { type: "Feature", properties: { name: "point" }, geometry: { type: "Point", coordinates: [-170, 52] } },
        ] })),
    }))
    const hintId = await uploadAll("writer", HINT_ZIP, "hints.zip")
    const hintsOf = async (user: string, body: unknown) => {
        const res = await postJson(user, `/imports/uploads/${hintId}/hints`, body)
        if (res.status !== 200) { return errorOf(res) }
        return (res.data.rows as { entry: string | null, rows: number | null, bbox: number[] | null, points: [number, number][], srid: number | null, error?: string }[]).map(h => ({
            entry: h.entry, rows: h.rows, bbox: h.bbox, srid: h.srid, ...h.error ? { error: h.error } : {},
            "point count": h.points.length,
            "points inside the bbox": !!h.bbox && h.points.every(([x, y]) => h.bbox!.some(b => x >= b[0] && x <= b[2] && y >= b[1] && y <= b[3])),
            ...h.points.length <= 3 ? { points: [...h.points].sort((a, b) => a[0] - b[0]) } : {},
        }))
    }
    result["03d assist hints"] = {
        "Shapefile (SRID from .prj, all points)": await hintsOf("writer", { format: "shapefile", inputs: [{ entry: "shp/a.shp" }, { entry: "shp/b.shp" }] }),
        "CSV (with position columns: points scattered from 600 rows, bbox over all) / no position columns (count only) / encoding given": await hintsOf("writer", {
            format: "csv", inputs: [{ entry: "data/pts.csv", xy: { x: "lon", y: "lat" } }, { entry: "data/a.csv", encoding: "UTF-8" }],
        }),
        "GeoJSON (lines use the centroid)": await hintsOf("writer", { format: "geojson", inputs: [{ entry: "geo/a.geojson" }] }),
        "GeoJSON (crossing the antimeridian -> two boxes)": await hintsOf("writer", { format: "geojson", inputs: [{ entry: "geo/aleut.geojson" }] }),
        "unreadable inputs continue with an error (missing entry, missing position column)": await hintsOf("writer", {
            format: "csv", inputs: [{ entry: "data/nothing.csv" }, { entry: "data/pts.csv", xy: { x: "lng", y: "lat" } }, { entry: "data/a.csv" }],
        }),
        "another user -> upload_not_found": await hintsOf("other", { format: "shapefile", inputs: [{ entry: "shp/a.shp" }] }),
        "format without hints -> invalid_request": await hintsOf("writer", { format: "filegdb", inputs: [{}] }),
        "too many inputs -> invalid_request": await hintsOf("writer", { format: "csv", inputs: Array.from({ length: IMPORT_HINT_INPUTS_MAX + 1 }, () => ({ entry: "data/a.csv" })) }),
        "unknown field -> invalid_request": await hintsOf("writer", { format: "csv", inputs: [{ entry: "data/a.csv", plan: {} }] }),
        "storage (no work directory is kept)": readdirSync(UploadDir()).filter(n => n.startsWith(hintId)).flatMap(n => [n.replace(hintId, "<id>"), ...n.endsWith(".preview") ? readdirSync(path.join(UploadDir(), n)) : []]).sort(),
    }
    await request("DELETE", `/imports/uploads/${hintId}`, "writer", TUS)

    // ---- 4. Cancel, per-user limit, cleanup ----
    const del = { other: (await request("DELETE", `/imports/uploads/${twoId}`, "other", TUS)).status, owner: (await request("DELETE", `/imports/uploads/${twoId}`, "writer", TUS)).status }
    const many: number[] = []
    for (let i = 0; i <= UPLOADS_PER_USER_MAX; i++) { many.push((await create("writer", 10, `f${i}.csv`)).status) }
    const otherCan = (await create("other", 10, "o.csv")).status
    const beforeCleanup = listed().length
    // Make it past the expiry (1 hour): age only writer's.
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    for (const name of readdirSync(UploadDir())) {
        const info = name.endsWith(".json") ? JSON.parse(readFileSync(path.join(UploadDir(), name), "utf8")) : null
        const owner = info?.metadata?.kz_user ?? JSON.parse(readFileSync(path.join(UploadDir(), `${name.replace(/\.preview$/, "")}.json`), "utf8")).metadata?.kz_user
        if (owner === TEST_USER_UID) { utimesSync(path.join(UploadDir(), name), old, old) }
    }
    const removed = CleanupUploads()
    result["04 cancel, limits, cleanup"] = {
        "cancel (404 for another user, 204 for the owner)": del,
        [`up to ${UPLOADS_PER_USER_MAX} per user (the next gets 429)`]: many,
        "another user can still upload": otherCan,
        [`removed by cleanup (writer's ${UPLOADS_PER_USER_MAX})`]: { before: beforeCleanup, removed: removed.length },
        "after cleanup": listed(),
    }
} finally {
    httpServer.close()
    await CloseIngestQueue().catch(e => console.error("[GOLDEN] queue close failed", e))
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.imports`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
