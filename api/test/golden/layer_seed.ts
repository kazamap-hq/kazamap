// Golden test for the privileges of seed and export.
//   POST /layers/:uid/seed          privileges (export.access, grants, whether the layer can be seen) and relay to tile-server's POST /layers/:id/seed
//   GET  /layers/:uid/jobs/:job_uid relay of tile-server jobs
//   GET  /layers/:uid/destinations  destinations this user may use (?usage=seed | pmtiles; narrowed by access of tile-server's GET /destinations)
//   POST /layers/:uid/export/pmtiles PMTiles export (same privileges as seed; always async to tile-server), GET /layers/:uid/exports (records)
//   GET  /layers/:uid/jobs/:job_uid/file PMTiles of a download destination (the requester or admin; relays Range)
//   PUT  /users/:uid/export_grant   grant / revoke the export privilege (properties.export_granted of users)
//   GET  /auth/me                   canExport
//
// tile-server is a stub: POST /layers and POST /layers/:id/seed (returns JSON, SSE or text depending on Accept; max_zoom 99 gives 422,
// max_zoom 98 gives an error event after streaming starts), GET /layers/:id/jobs/:job_uid, GET /destinations, POST /layers/:id/export/pmtiles
// (max_zoom 99 gives a direct 409), GET /layers/:id/jobs/:job_uid/file (download jobs only; Range gives 206). Results are compared with layer_seed.golden.json.
//
//   cd api && npx tsx test/golden/layer_seed.ts

import "ansuko/plugins/prototype"
import _ from "ansuko"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import * as yaml from "js-yaml"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, RunService, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "layer_seed.golden.json")
const OTHER_USER_UID = "GOLD-SEED-OTHER-001"
const ADMIN_USER_UID = "GOLD-SEED-ADMIN-001"
const USER_UIDS = [TEST_USER_UID, OTHER_USER_UID, ADMIN_USER_UID]

// role_check_cache_sec: 0 ... to see the decision right after a grant changes (grants are not cached anyway, but role reloading is aligned too)
setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0 })
// GET /users reads Redis to decide for invited users (leftovers of earlier golden tests may exist), so the setting is put here (same as auth_none.ts)
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_layer_seed:"

// ---- tile-server stub ----
type Sent = { method: string, path: string, accept: string | null, body: Record<string, any> | null }
const sent: Sent[] = []
const SEED_ROW = { status: "active", tile_count: 3, cached_count: 1, skipped_count: 2, total_estimate: 6 }
/** A job tile-server made (a different job_uid per seed; looked up with GET /layers/:id/jobs) */
const jobs = new Map<string, Record<string, unknown>>()
let jobSeq = 0
const newJob = (layerId: string, row: Record<string, unknown>) => {
    const jobUid = `JOB0-0000-0000-${String(++jobSeq).padStart(4, "0")}`
    jobs.set(jobUid, { layer_id: layerId, job_uid: jobUid, ...row })
    return jobUid
}
/** destinations.yaml of tile-server (the shape of GET /destinations; the bucket and root path are not returned) */
const DESTINATIONS = [
    { name: "archive", type: "s3", access: "admin", usages: ["seed", "pmtiles"] },
    { name: "nas", type: "dir", access: "user", usages: ["seed", "pmtiles"] },
    { name: "mine", type: "download", access: "user", usages: ["pmtiles"] },
    { name: "granted_only", type: "dir", access: "granted", usages: ["seed", "pmtiles"] },
    { name: "odd_access", type: "dir", access: "everyone", usages: ["seed", "pmtiles"] },
]
/** Contents of a download PMTiles (stub) */
const PMTILES_BYTES = "PMTiles-golden-bytes-0123456789"
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => {
            res.writeHead(status, { "Content-Type": "application/json" })
            res.end(JSON.stringify(data))
        }
        if (req.headers.authorization !== "Bearer golden-tile-key") { return send(401, { result: false, reason: "unauthorized" }) }
        const url = new URL(req.url ?? "/", "http://stub")
        const data = body ? JSON.parse(body) : null
        if (req.method === "GET" && url.pathname === "/layers") { return send(200, { result: true, rows: [] }) }
        if (req.method === "GET" && url.pathname === "/destinations") { return send(200, { result: true, rows: DESTINATIONS }) }
        sent.push({ method: req.method!, path: url.pathname, accept: req.headers.accept ?? null, body: data })
        if (req.method === "POST" && url.pathname === "/layers") {
            return send(201, { result: true, rows: [{ layer_id: data.layer_id, cache_buster: "0", srid: 4326, tile_url_template: `/tiles/${data.layer_id}/{z}/{x}/{y}.pbf` }] })
        }
        const seed = url.pathname.match(/^\/layers\/([^/]+)\/seed$/)
        if (req.method === "POST" && seed) {
            if (data.max_zoom === 99) {
                return send(422, { result: false, rows: [], position: "LAYERS", reason: "seed_too_large", message: "seed would cover 999 tiles (limit 10)", detail: { total_estimate: 999, limit: 10 } })
            }
            if (data.mode === "async") {
                const jobUid = newJob(seed[1], { status: "building", phase: "render", tile_count: 0 })
                return send(200, { result: true, rows: [{ layer_id: seed[1], job_uid: jobUid, status: "building", job_status_url: `/layers/${seed[1]}/jobs/${jobUid}` }] })
            }
            const accept = req.headers.accept ?? ""
            const failed = data.max_zoom === 98
            const jobUid = newJob(seed[1], failed ? { status: "error", error_message: "layer_rebuilt" } : SEED_ROW)
            if (accept.includes("text/event-stream")) {
                res.writeHead(200, { "Content-Type": "text/event-stream" })
                res.write(`event: start\ndata: ${JSON.stringify({ layer_id: seed[1], job_uid: jobUid })}\n\n`)
                res.write(`data: ${JSON.stringify({ phase: "render", total_estimate: 6, done: 3 })}\n\n`)
                if (failed) {
                    res.end(`event: error\ndata: ${JSON.stringify({ reason: "layer_rebuilt", message: "internal detail" })}\n\n`)
                } else {
                    res.end(`event: done\ndata: ${JSON.stringify(jobs.get(jobUid))}\n\n`)
                }
                return
            }
            if (accept.includes("text/plain")) {
                res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" })
                res.write(`seed ${jobUid}: layer ${seed[1]}, z0-${data.max_zoom}\n`)
                res.end("\rrendering 6/6 tiles (100%)\ndone: rendered 3, cached 1, skipped 2 of 6 tiles\n")
                return
            }
            return send(200, { result: true, rows: [jobs.get(jobUid)] })
        }
        const pmtiles = url.pathname.match(/^\/layers\/([^/]+)\/export\/pmtiles$/)
        if (req.method === "POST" && pmtiles) {
            if (data.max_zoom === 99) {
                return send(409, { result: false, rows: [], position: "LAYERS", reason: "export_not_applicable", message: "pmtiles export requires cache_mode=\"cache\"" })
            }
            const jobUid = newJob(pmtiles[1], { status: "active", tile_count: 7, destination: data.destination ?? null })
            return send(200, { result: true, rows: [{ layer_id: pmtiles[1], job_uid: jobUid, status: "building", job_status_url: `/layers/${pmtiles[1]}/jobs/${jobUid}` }] })
        }
        const file = url.pathname.match(/^\/layers\/([^/]+)\/jobs\/([^/]+)\/file$/)
        if (req.method === "GET" && file) {
            const row = jobs.get(file[2])
            if (!row || row.destination !== "mine") { res.writeHead(404); res.end(); return }
            const range = req.headers.range?.match(/^bytes=(\d+)-(\d+)$/)
            const headers = { "Content-Type": "application/vnd.pmtiles", "Content-Disposition": `attachment; filename="${file[1]}-${file[2]}.pmtiles"`, "Accept-Ranges": "bytes", "X-Internal": "secret" }
            if (range) {
                const [from, to] = [Number(range[1]), Number(range[2])]
                res.writeHead(206, { ...headers, "Content-Range": `bytes ${from}-${to}/${PMTILES_BYTES.length}`, "Content-Length": String(to - from + 1) })
                res.end(PMTILES_BYTES.slice(from, to + 1))
                return
            }
            res.writeHead(200, { ...headers, "Content-Length": String(PMTILES_BYTES.length) })
            res.end(PMTILES_BYTES)
            return
        }
        const job = url.pathname.match(/^\/layers\/([^/]+)\/jobs\/([^/]+)$/)
        if (req.method === "GET" && job) {
            return jobs.has(job[2])
                ? send(200, { result: true, rows: [jobs.get(job[2])] })
                : send(404, { result: false, rows: [], reason: "job_not_found" })
        }
        send(404, {})
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Put: PutConfig, Get: GetConfig } = await import("kazamap-shared/helpers/config")

const ROLES = ["golden_reader"]

const SETUP_SQL = `
DROP SCHEMA IF EXISTS golden_sd CASCADE;
CREATE SCHEMA golden_sd;
GRANT USAGE ON SCHEMA golden_sd TO kazamap_app, golden_reader;
CREATE TABLE golden_sd.points (id int PRIMARY KEY, name text, geom geometry(Point, 4326));
INSERT INTO golden_sd.points SELECT g, 'p' || g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
GRANT SELECT ON golden_sd.points TO kazamap_app;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.layer_seeds;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${USER_UIDS.map(u => `'${u}'`).join(", ")});
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name, provider, subject, password_hash) VALUES
    ('${TEST_USER_UID}', 'user', NULL, 'golden-seed-me@example.jp', 'me', 'password', 'golden-seed-me@example.jp', 'hash-of-me'),
    ('${OTHER_USER_UID}', 'user', NULL, 'golden-seed-other@example.jp', 'other', 'password', 'golden-seed-other@example.jp', 'hash-of-other'),
    ('${ADMIN_USER_UID}', 'admin', NULL, 'golden-seed-admin@example.jp', 'admin', 'password', 'golden-seed-admin@example.jp', 'hash-of-admin');
`
const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_sd CASCADE;
TRUNCATE ${SYSTEM_SCHEMA}.map_layers, ${SYSTEM_SCHEMA}.layer_seeds;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN (${USER_UIDS.map(u => `'${u}'`).join(", ")});
`

type Who = { uid: string, pgRole: string | null, role: string, isApi?: boolean }
const ME: Who = { uid: TEST_USER_UID, pgRole: null, role: "user" }
const OTHER: Who = { uid: OTHER_USER_UID, pgRole: null, role: "user" }
const ADMIN: Who = { uid: ADMIN_USER_UID, pgRole: null, role: "admin" }
const eventOf = (who: Who) => ({ userInfo: { user: { ...who } } })

let layerUid = ""
const mask = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null, (_k, x) => {
    if (typeof x !== "string") { return x }
    let s = layerUid ? x.split(layerUid).join("<layer>") : x
    if (/^\d{4}-\d{2}-\d{2}T/.test(s)) { return "<time>" }
    USER_UIDS.forEach((u, i) => { s = s.split(u).join(["<me>", "<other>", "<admin>"][i]) })
    return s
}))

const call = async (who: Who, service: string, method: string, routePath: string[], data?: unknown, headers: Record<string, string> = {}) => {
    const res = await RunService(Services[service][method], { path: routePath, queryString: {}, data, headers }, eventOf(who))
    const body = res.body as any
    if (res.text) { return mask({ http: res.statusCode ?? 200, contentType: res.headers?.["content-type"] ?? null, text: res.text }) }
    // The response rows also have status (the job state), so the HTTP status goes in http
    return mask((res.statusCode && res.statusCode !== 200) || body?.result === false
        ? { http: res.statusCode ?? 200, reason: body?.reason ?? null, ..._.pick(body ?? {}, ["message", "detail"]) }
        : { http: 200, ...(Array.isArray(body?.rows) && body.rows.length !== 1 ? { rows: body.rows } : body?.rows?.[0]) })
}
const seed = (who: Who, data: unknown, headers?: Record<string, string>) => call(who, "layers", "post_index", [layerUid, "seed"], data, headers)
const setAccess = (access: string | undefined) => {
    const app = { ...(GetConfig<Record<string, unknown>>("app") || {}) }
    PutConfig("app", access === undefined ? _.omit(app, ["export"]) : { ...app, export: { access } })
}
const lastJob = () => `JOB0-0000-0000-${String(jobSeq).padStart(4, "0")}`
const sentSince = (n: number) => mask(sent.slice(n).map(s => ({ ...s, path: s.path })))

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const userVersions = async (uid: string) =>
    (await admin.query(`SELECT properties::text AS properties, password_hash FROM ${SYSTEM_SCHEMA}.users WHERE uid = $1 ORDER BY created_at, id`, [uid])).rows

try {
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    const scanned = await call(ME, "tables", "post_scan", [])
    if ((scanned as any).http !== 200) { throw new Error(`scan failed: ${JSON.stringify(scanned)}`) }
    const tableUid = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_sd' AND table_name = 'points'`)).rows[0].uid
    const created = await call(ME, "layers", "post_index", [], { name: "Points", source: { kind: "table", table_uid: tableUid, geom_column: "geom" }, style: null }) as any
    layerUid = created.uid
    if (!layerUid) { throw new Error(`create failed: ${JSON.stringify(created)}`) }
    layerUid = layerUid.trim()

    // ---- 1. default (export.access not written = admin) ----
    setAccess(undefined)
    let n = sent.length
    result["01 default is admin only"] = {
        "user": await seed(ME, { max_zoom: 3 }),
        "nothing sent to tile-server": sentSince(n),
        "admin (even if not the owner; a JSON sync is called over SSE and awaited)": await seed(ADMIN, { min_zoom: 0, max_zoom: 3, bbox: [139, 35, 140, 36], params: { k: 1 }, mode: "sync", layer_id: "ignored" }),
        "sent to tile-server (layer_id is the uid; the body has only the fixed keys)": sentSince(n),
        "/auth/me canExport": {
            user: ((await call(ME, "auth", "get_me", [])) as any).canExport,
            admin: ((await call(ADMIN, "auth", "get_me", [])) as any).canExport,
        },
    }

    // ---- 2. user ----
    setAccess("user")
    n = sent.length
    result["02 user: async and jobs"] = {
        "async": await seed(ME, { max_zoom: 3, mode: "async" }),
        "job": await call(ME, "layers", "get_index", [layerUid, "jobs", lastJob()]),
        "no such job": await call(ME, "layers", "get_index", [layerUid, "jobs", "JOB-NONE"]),
        "seed by a non-owner": await seed(OTHER, { max_zoom: 3 }),
        "job of a non-owner": await call(OTHER, "layers", "get_index", [layerUid, "jobs", lastJob()]),
        "sent to tile-server": sentSince(n),
    }

    // ---- 3. body and tile-server failures ----
    n = sent.length
    result["03 body and failures"] = {
        "destination is not a string": await seed(ME, { max_zoom: 3, destination: { type: "dir", root: "/" } }),
        "body is an array": await seed(ME, [1, 2]),
        "422 passes through (reason, message, detail)": await seed(ME, { max_zoom: 99 }),
        "a failure after streaming started is 502 (reason only)": await seed(ME, { max_zoom: 98 }),
        "no such layer": await call(ME, "layers", "post_index", ["NO-SUCH-LAYER-00001", "seed"], { max_zoom: 3 }),
        "sent to tile-server (destination; array body; a missing layer is not sent)": sentSince(n),
    }

    // ---- 4. streaming progress ----
    n = sent.length
    result["04 streaming (Accept of sync)"] = {
        "text/plain": await seed(ME, { max_zoom: 3 }, { accept: "text/plain" }),
        "text/event-stream": await seed(ME, { max_zoom: 3 }, { accept: "text/event-stream" }),
        "async is JSON regardless of Accept": await seed(ME, { max_zoom: 3, mode: "async" }, { accept: "text/plain" }),
        "Accept sent to tile-server": (sentSince(n) as Sent[]).map(s => s.accept),
    }

    // ---- 5. the source table is not visible ----
    n = sent.length
    result["05 the table is invisible to the requester's effective role"] = {
        "pg_role is golden_reader (cannot read points)": await seed({ ...ME, pgRole: "golden_reader" }, { max_zoom: 3 }),
        "nothing sent to tile-server": sentSince(n),
    }

    // ---- 6. granted ----
    setAccess("granted")
    const before = await userVersions(TEST_USER_UID)
    const grant = (who: Who, uid: string, data: unknown) => call(who, "users", "put_index", [uid, "export_grant"], data)
    const listed = async () => (((await call(ADMIN, "users", "get_index", [])) as any).users as any[])
        .filter(u => ["<me>", "<other>", "<admin>"].includes(u.uid)).map(u => _.pick(u, ["uid", "export_granted"]))
    const r6: Record<string, unknown> = {}
    r6["before granting"] = { me: await seed(ME, { max_zoom: 3, mode: "async" }), admin: await seed(ADMIN, { max_zoom: 3, mode: "async" }), canExport: ((await call(ME, "auth", "get_me", [])) as any).canExport }
    r6["grant"] = await grant(ADMIN, TEST_USER_UID, { granted: true })
    r6["the same again (no version added)"] = await grant(ADMIN, TEST_USER_UID, { granted: true })
    r6["list"] = await listed()
    r6["after granting"] = { me: await seed(ME, { max_zoom: 3, mode: "async" }), canExport: ((await call(ME, "auth", "get_me", [])) as any).canExport }
    r6["an API key behaves like its owner"] = await seed({ ...ME, isApi: true }, { max_zoom: 3, mode: "async" })
    r6["revoke"] = await grant(ADMIN, TEST_USER_UID, { granted: false })
    r6["after revoking"] = await seed(ME, { max_zoom: 3, mode: "async" })
    r6["wrong body"] = await grant(ADMIN, TEST_USER_UID, { granted: "yes" })
    r6["nonexistent user"] = await grant(ADMIN, "GOLD-NO-SUCH-USER01", { granted: true })
    r6["users versions (the password hash is copied)"] = { before, after: await userVersions(TEST_USER_UID) }
    result["06 granted: grant (users properties.export_granted)"] = r6

    setAccess("none")
    result["07 none: even admin cannot use it"] = { admin: await seed(ADMIN, { max_zoom: 3, mode: "async" }) }
    setAccess("bogus")
    result["08 an unknown value is treated as admin"] = { user: await seed(ME, { max_zoom: 3, mode: "async" }), admin: await seed(ADMIN, { max_zoom: 3, mode: "async" }) }

    // ---- 9. records ----
    result["09 ledger (GET /layers/:uid/seeds; newest first; state comes from tile-server jobs)"] = {
        "owner": await call(ME, "layers", "get_index", [layerUid, "seeds"]),
        "admin": ((await call(ADMIN, "layers", "get_index", [layerUid, "seeds"])) as any).rows?.length ?? null,
        "non-owner": await call(OTHER, "layers", "get_index", [layerUid, "seeds"]),
        "ledger rows (only those that created a job; 422, destination and rejected ones are not listed)": (await admin.query(
            `SELECT job_uid, created_user_uid, request::text, via_api_key FROM ${SYSTEM_SCHEMA}.layer_seeds ORDER BY id`)).rows.map(r => mask(r)),
    }

    // ---- 10. destinations (access of tile-server's destinations.yaml must match together with export.access) ----
    setAccess("user")
    n = sent.length
    const destinations = (who: Who) => call(who, "layers", "get_index", [layerUid, "destinations"])
    result["10 destination"] = {
        "usable destinations: user (download cannot be used for seed so it is hidden; an unknown access is admin)": await destinations(ME),
        "usable destinations: admin": await destinations(ADMIN),
        "usable destinations: non-owner": await destinations(OTHER),
        "access: user destination": await seed(ME, { max_zoom: 3, destination: "nas", mode: "async" }),
        "access: admin destination by a user": await seed(ME, { max_zoom: 3, destination: "archive", mode: "async" }),
        "access: admin destination by an admin": await seed(ADMIN, { max_zoom: 3, destination: "archive", mode: "async" }),
        "access: granted destination (not granted)": await seed(ME, { max_zoom: 3, destination: "granted_only", mode: "async" }),
        "an unknown access is admin": await seed(ME, { max_zoom: 3, destination: "odd_access", mode: "async" }),
        "download (PMTiles only)": await seed(ME, { max_zoom: 3, destination: "mine", mode: "async" }),
        "unregistered name": await seed(ME, { max_zoom: 3, destination: "../../etc", mode: "async" }),
        "sent to tile-server (rejected ones are not sent)": sentSince(n),
    }
    setAccess("admin")
    result["10 destination"] = {
        ...result["10 destination"] as object,
        "with export.access admin the user's list is empty": await destinations(ME),
        "with export.access admin a user's seed (even if the destination access is user)": await seed(ME, { max_zoom: 3, destination: "nas", mode: "async" }),
    }

    // ---- 11. PMTiles export (same privileges as seed; always async from the api; records have kind = pmtiles) ----
    setAccess("user")
    n = sent.length
    const pm = (who: Who, data: unknown) => call(who, "layers", "post_index", [layerUid, "export", "pmtiles"], data)
    const fileOf = async (who: Who, jobUid: string, headers: Record<string, string> = {}) => {
        const res = await RunService(Services.layers.get_index, { path: [layerUid, "jobs", jobUid, "file"], queryString: {}, headers }, eventOf(who))
        return mask(res.text
            ? { http: res.statusCode, headers: _.pick(res.headers ?? {}, ["content-type", "content-length", "content-range", "accept-ranges", "content-disposition", "x-internal"]), text: res.text }
            : { http: res.statusCode, reason: (res.body as any)?.reason ?? null })
    }
    const r11: Record<string, unknown> = {}

    r11["usable destinations: usage=pmtiles (user)"] = mask((await RunService(Services.layers.get_index, { path: [layerUid, "destinations"], queryString: { usage: "pmtiles" }, headers: {} }, eventOf(ME))).body?.rows)
    r11["usable destinations: unknown usage"] = mask(_.pick((await RunService(Services.layers.get_index, { path: [layerUid, "destinations"], queryString: { usage: "zip" }, headers: {} }, eventOf(ME))).body ?? {}, ["reason"]))
    r11["no destination"] = await pm(ME, { min_zoom: 0, max_zoom: 5, mode: "sync", bbox: [1, 2, 3, 4] })
    const plainJob = lastJob()
    r11["download (access: user)"] = await pm(ME, { max_zoom: 5, destination: "mine" })
    const myDownload = lastJob()
    r11["dir (access: user)"] = await pm(ME, { max_zoom: 5, destination: "nas" })
    r11["access: admin destination by a user"] = await pm(ME, { max_zoom: 5, destination: "archive" })
    r11["unregistered name"] = await pm(ME, { max_zoom: 5, destination: "../x" })
    r11["destination is not a string"] = await pm(ME, { max_zoom: 5, destination: ["mine"] })
    r11["direct layer (tile-server's 409 passes through)"] = await pm(ME, { max_zoom: 99 })
    r11["non-owner"] = await pm(OTHER, { max_zoom: 5 })
    r11["admin requests a download"] = await pm(ADMIN, { max_zoom: 5, destination: "mine" })
    const adminDownload = lastJob()
    r11["sent to tile-server (always async; the body has only the fixed keys; rejected ones are not sent)"] = sentSince(n)
    r11["ledger (GET /layers/:uid/exports)"] = await call(ME, "layers", "get_index", [layerUid, "exports"])
    r11["PMTiles are not mixed into the seed list (count)"] = ((await call(ADMIN, "layers", "get_index", [layerUid, "seeds"])) as any).rows?.length ?? null
    r11["download: the requester"] = await fileOf(ME, myDownload)
    r11["download: Range (206; Content-Range is relayed; internal headers are not)"] = await fileOf(ME, myDownload, { range: "bytes=0-6" })
    r11["download: admin (even if not the requester)"] = await fileOf(ADMIN, myDownload)
    r11["download: the owner (user) downloads what admin requested"] = await fileOf(ME, adminDownload)
    r11["download: a job without a destination"] = await fileOf(ME, plainJob)
    r11["download: a seed job"] = await fileOf(ADMIN, "JOB0-0000-0000-0011")
    r11["download: non-owner"] = await fileOf(OTHER, myDownload)
    r11["download: no such job"] = await fileOf(ME, "JOB0-NONE-0000-0000")
    setAccess("admin")
    r11["a user's export after export.access became admin"] = await pm(ME, { max_zoom: 5 })
    r11["a user's download after export.access became admin (permission removed after requesting)"] = await fileOf(ME, myDownload)
    r11["kind of ledger rows"] = (await admin.query(
        `SELECT job_uid, kind, request::text FROM ${SYSTEM_SCHEMA}.layer_seeds WHERE kind = 'pmtiles' ORDER BY id`)).rows.map(r => mask(r))
    result["11 PMTiles export"] = r11

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN]", "cleanup failed", e))
    await admin.end()
    await Redis.Close().catch(() => undefined)
    await Close()
    stub.close()
}
