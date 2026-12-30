// Golden test for basemap export (tile-server POST /basemaps/:id/build, manager/basemap.ts, basemap_pmtiles.ts).
// Starts the real tile-server (tile-server/src/app.ts) as a child process (same shape as tile_simplify.ts; Redis is not used, so mode: sync),
// reads the written PMTiles, and checks the tile layers and feature attributes.
//
// Fixtures (names start with golden_tbm_; removed before and after)
// - Owner role golden_tbm_owner, connection user golden_tbm_app, schema golden_tbm_tile (created by the migration CLI).
// - golden_tbm_kz (prefix kz_) stands in for the kazamap system schema: region_masters and region_master_details (same columns as the api's migrate).
// The connection user gets SELECT. golden_tbm_secret has the same tables but no grant (unreadable).
// Master zz.area (a 0.1 degree box, lon 139.70 to 139.80, lat 35.60 to 35.70):
// state S1: the whole area (z0 to z10 use the master geometry)
// county C1, C2: west half and east half (z4 to z10 use the master geometry, z11 to z14 use the source boundary). C2 has a name only in ja_JP (name falls back to ja_JP because en_US is missing)
// county C0: an old version at the same place as C1 (until 2019; not shown at the 2026-01-01 point in time)
// county C3: has no master geometry, only a source boundary (shown from z11)
// Source boundaries (source zz.detail): C1, C2, C3 at z11 to z14. C0 (a code that exists only in the old version) is also in the north-west corner at z11 to z14 (not shown at 2026-01-01).
//
// What it checks
// - A key is required (POST returns 401 even with TILE_SERVER_AUTH=none; latest.pmtiles can be fetched without a key).
// - Body validation (422), an unreadable schema (409 basemap_source_unreadable), an output destination that is not registered (400).
// - The created row (tile count, content count where identical contents are merged, number of extent grid cells), the PMTiles header (extent, zoom), and metadata vector_layers.
// - Tiles: z5 has state and county (master); z12 and z14 have county (source boundary, C3 included) and county_label; C0 is absent; attributes code, level, name, name_<locale>.
// - Boundary line layer (kind: boundary): one line merging the outer rings of C1 and C2, where the shared edge (lon 139.75) appears once (line length / perimeter is about 1.25;
// it would be about 1.5 if drawn twice). Edges made by clipping polygons at the tile extent do not appear (same ratio at z11, where tiles split).
// - Rebuilding removes the previous rows and files. GET /basemaps/:id/jobs/:job_uid.
// - A stalled build (status building with updated_at older than 10 minutes) becomes error on GET jobs, and rebuilding also removes the half-written file.
// - Ready-made files (PUT /basemaps/:id/file, GET /basemaps/:id/info): key, header, wrong contents, a sender that goes away, 409 while building, replacement.
//
//   cd api && npx tsx test/golden/tile_basemaps.ts

import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import * as yaml from "js-yaml"
import _ from "ansuko"
import pg from "pg"
import { CheckBasemapPmtiles } from "../../../tile-server/src/manager/basemap_check"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_basemaps.golden.json")
// The PMTiles directory (varint sequence) is read with the s2-pmtiles code from tile-server.
const { deserializeDir, zxyToTileID } = await import(path.join(TILE_DIR, "node_modules/s2-pmtiles/dist/index.js")) as {
    deserializeDir: (b: Uint8Array) => { tileID: number, offset: number, length: number, runLength: number }[]
    zxyToTileID: (z: number, x: number, y: number) => number
}

const P = "golden_tbm_"
const OWNER = `${P}owner`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const KZ = `${P}kz`
const SECRET = `${P}secret`
const KEY = "golden-tile-key-tbm"
const PASSWORD = "golden-tbm-pass-app-1"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tbm-"))
const configDir = path.join(tmp, "config")
const pmtilesDir = path.join(tmp, "pmtiles")
mkdirSync(configDir)
mkdirSync(pmtilesDir)

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const cleanup = async () => {
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, KZ, SECRET]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_simplify.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORD })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

const box = (w: number, s: number, e: number, n: number) => `ST_Multi(ST_MakeEnvelope(${w}, ${s}, ${e}, ${n}, 4326))`
const TABLES = (schema: string) => `
CREATE SCHEMA ${schema};
CREATE TABLE ${schema}.kz_region_masters (
    master_id TEXT NOT NULL, level TEXT NOT NULL, code TEXT NOT NULL, parent_code TEXT, name JSONB NOT NULL,
    valid_from DATE NOT NULL, valid_to DATE NOT NULL, bbox geometry(MultiPolygon, 4326), point geometry(Point, 4326),
    geom geometry(MultiPolygon, 4326), extra JSONB, PRIMARY KEY (master_id, level, code, valid_from, valid_to));
CREATE TABLE ${schema}.kz_region_master_details (
    master_id TEXT NOT NULL, level TEXT NOT NULL, source TEXT NOT NULL, code TEXT NOT NULL, zoom SMALLINT NOT NULL,
    geom geometry(MultiPolygon, 4326) NOT NULL, PRIMARY KEY (master_id, level, source, zoom, code));
INSERT INTO ${schema}.kz_region_masters (master_id, level, code, parent_code, name, valid_from, valid_to, point, geom) VALUES
    ('zz.area', 'state', 'S1', NULL, '{"en_US": "State One", "ja_JP": "州一"}', '-infinity', 'infinity', ST_SetSRID(ST_MakePoint(139.75, 35.65), 4326), ${box(139.70, 35.60, 139.80, 35.70)}),
    ('zz.area', 'county', 'C1', 'S1', '{"en_US": "County One", "ja_JP": "郡一"}', '2020-01-01', 'infinity', ST_SetSRID(ST_MakePoint(139.725, 35.65), 4326), ${box(139.70, 35.60, 139.75, 35.70)}),
    ('zz.area', 'county', 'C2', 'S1', '{"ja_JP": "郡二"}', '-infinity', 'infinity', ST_SetSRID(ST_MakePoint(139.775, 35.65), 4326), ${box(139.75, 35.60, 139.80, 35.70)}),
    ('zz.area', 'county', 'C0', 'S1', '{"en_US": "Old County"}', '-infinity', '2020-01-01', ST_SetSRID(ST_MakePoint(139.725, 35.65), 4326), ${box(139.70, 35.60, 139.75, 35.70)}),
    ('zz.area', 'county', 'C3', 'S1', '{"en_US": "Detail Only"}', '-infinity', 'infinity', NULL, NULL);
INSERT INTO ${schema}.kz_region_master_details (master_id, level, source, code, zoom, geom)
SELECT 'zz.area', 'county', 'zz.detail', c.code, z, c.geom
FROM (VALUES ('C1', ${box(139.70, 35.60, 139.75, 35.70)}), ('C2', ${box(139.75, 35.60, 139.80, 35.70)}), ('C3', ${box(139.79, 35.69, 139.80, 35.70)}),
    ('C0', ${box(139.70, 35.69, 139.71, 35.70)})) AS c(code, geom)
CROSS JOIN generate_series(11, 14) AS z;
`

const LAYERS = [
    { id: "state", kind: "polygon", master: "zz.area", levels: ["state"], day: "2026-01-01", minzoom: 0, maxzoom: 10, detail: null },
    { id: "county", kind: "polygon", master: "zz.area", levels: ["county"], day: "2026-01-01", minzoom: 4, maxzoom: 14, detail: { source: "zz.detail", minzoom: 11 } },
    { id: "county_label", kind: "point", master: "zz.area", levels: ["county"], day: "2026-01-01", minzoom: 8, maxzoom: 14, detail: null },
]
const BODY = { schema: KZ, prefix: "kz_", name_locale: "en_US", layers: LAYERS }

// ---- Decode MVT (geometry type and attributes of the features in each layer) ----
type Field = { field: number, wire: number, value: number | Buffer }
const readVarint = (buf: Buffer, pos: { i: number }): number => {
    let result = 0
    let shift = 0
    for (;;) {
        const b = buf[pos.i++]
        result += (b & 0x7f) * 2 ** shift
        if (b < 0x80) { return result }
        shift += 7
    }
}
const readFields = (buf: Buffer): Field[] => {
    const pos = { i: 0 }
    const out: Field[] = []
    while (pos.i < buf.length) {
        const key = readVarint(buf, pos)
        const field = Math.floor(key / 8)
        const wire = key % 8
        if (wire === 0) { out.push({ field, wire, value: readVarint(buf, pos) }) }
        else if (wire === 2) {
            const len = readVarint(buf, pos)
            out.push({ field, wire, value: buf.subarray(pos.i, pos.i + len) })
            pos.i += len
        }
        else if (wire === 5) { out.push({ field, wire, value: buf.readUInt32LE(pos.i) }); pos.i += 4 }
        else if (wire === 1) { out.push({ field, wire, value: 0 }); pos.i += 8 }
        else { throw new Error(`unsupported wire type ${wire}`) }
    }
    return out
}
const readPacked = (buf: Buffer): number[] => {
    const pos = { i: 0 }
    const out: number[] = []
    while (pos.i < buf.length) { out.push(readVarint(buf, pos)) }
    return out
}
const GEOM_TYPES: Record<number, string> = { 1: "point", 2: "line", 3: "polygon" }
/** Lists "geometry type, attributes (in key order)" per layer. */
const decodeMvt = (body: Buffer): Record<string, string[]> => {
    const out: Record<string, string[]> = {}
    for (const layer of readFields(body).filter(f => f.field === 3)) {
        const fields = readFields(layer.value as Buffer)
        const name = (fields.find(f => f.field === 1)!.value as Buffer).toString("utf-8")
        const keys = fields.filter(f => f.field === 3).map(f => (f.value as Buffer).toString("utf-8"))
        const values = fields.filter(f => f.field === 4).map(f => {
            const v = readFields(f.value as Buffer)[0]
            return v.field === 1 ? (v.value as Buffer).toString("utf-8") : String(v.value)
        })
        out[name] = fields.filter(f => f.field === 2).map(feature => {
            const ff = readFields(feature.value as Buffer)
            const tags = readPacked((ff.find(f => f.field === 2)?.value as Buffer) ?? Buffer.alloc(0))
            const props: Record<string, string> = {}
            for (let i = 0; i + 1 < tags.length; i += 2) { props[keys[tags[i]]] = values[tags[i + 1]] }
            const type = GEOM_TYPES[ff.find(f => f.field === 3)?.value as number] ?? "?"
            return `${type} ${JSON.stringify(Object.fromEntries(Object.entries(props).sort(([a], [b]) => a.localeCompare(b))))}`
        }).sort()
    }
    return out
}

/**
  * For the line features of layer `name`: the feature count and the line length (tile coordinates) / perimeter of the line extent (2 decimals). MVT geometry is MoveTo (1) and LineTo (2) commands with zigzag deltas.
 */
const lineStats = (body: Buffer, name: string): { features: number, types: string[], length_per_perimeter: number } | null => {
    const layer = readFields(body).filter(f => f.field === 3).map(f => readFields(f.value as Buffer))
        .find(fields => (fields.find(f => f.field === 1)!.value as Buffer).toString("utf-8") === name)
    if (!layer) { return null }
    const features = layer.filter(f => f.field === 2).map(f => readFields(f.value as Buffer))
    let length = 0
    const xs: number[] = []
    const ys: number[] = []
    for (const ff of features) {
        const cmds = readPacked((ff.find(f => f.field === 4)?.value as Buffer) ?? Buffer.alloc(0))
        let x = 0, y = 0
        for (let i = 0; i < cmds.length;) {
            const id = cmds[i] & 7
            const count = cmds[i] >> 3
            i++
            for (let k = 0; k < count && id !== 7; k++) {
                const dx = (cmds[i] >>> 1) ^ -(cmds[i] & 1)
                const dy = (cmds[i + 1] >>> 1) ^ -(cmds[i + 1] & 1)
                i += 2
                if (id === 2) { length += Math.hypot(dx, dy) }
                x += dx
                y += dy
                xs.push(x)
                ys.push(y)
            }
        }
    }
    const perimeter = 2 * ((Math.max(...xs) - Math.min(...xs)) + (Math.max(...ys) - Math.min(...ys)))
    return {
        features: features.length,
        types: _.uniq(features.map(ff => GEOM_TYPES[ff.find(f => f.field === 3)?.value as number] ?? "?")),
        length_per_perimeter: Math.round(length / perimeter * 100) / 100,
    }
}

// ---- Read PMTiles (header, metadata, z/x/y tiles) ----
const readPmtiles = (file: Buffer) => {
    const u64 = (at: number) => Number(file.readBigUInt64LE(at))
    const header = {
        magic: file.subarray(0, 7).toString("ascii"), version: file[7],
        rootOffset: u64(8), rootLength: u64(16), metadataOffset: u64(24), metadataLength: u64(32), leafOffset: u64(40), leafLength: u64(48),
        dataOffset: u64(56), addressed: u64(72), entries: u64(80), contents: u64(88),
        clustered: file[96], internalCompression: file[97], tileCompression: file[98], tileType: file[99], minZoom: file[100], maxZoom: file[101],
        bounds: [0, 4, 8, 12].map(o => file.readInt32LE(102 + o) / 1e7), centerZoom: file[118],
    }
    const dir = (offset: number, length: number) => deserializeDir(gunzipSync(file.subarray(offset, offset + length)))
    const tile = (z: number, x: number, y: number): Buffer | null => {
        const id = zxyToTileID(z, x, y)
        let entries = dir(header.rootOffset, header.rootLength)
        for (let depth = 0; depth < 4; depth++) {
            const e = [...entries].reverse().find(e => e.tileID <= id)
            if (!e) { return null }
            if (e.runLength === 0) { entries = dir(header.leafOffset + e.offset, e.length); continue }
            if (id >= e.tileID + e.runLength) { return null }
            return gunzipSync(file.subarray(header.dataOffset + e.offset, header.dataOffset + e.offset + e.length))
        }
        return null
    }
    const metadata = JSON.parse(gunzipSync(file.subarray(header.metadataOffset, header.metadataOffset + header.metadataLength)).toString("utf-8"))
    return { header, metadata, tile }
}

/** The z tile that contains the given longitude and latitude. */
const tileOf = (z: number, lon: number, lat: number) => {
    const n = 2 ** z
    const x = Math.floor((lon + 180) / 360 * n)
    const r = lat * Math.PI / 180
    const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n)
    return { z, x, y }
}

const baseDb = { ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let allOutput = ""

interface Server {
    base: string
    call: (method: string, p: string, body?: unknown, key?: boolean) => Promise<{ status: number, json: any, raw: Buffer }>
}

/** Writes db.yaml, starts tile-server, runs fn, then stops it. */
const withServer = async <T>(env: Record<string, string>, fn: (s: Server) => Promise<T>): Promise<T> => {
    const cacheDir = mkdtempSync(path.join(tmp, "cache-"))
    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, PMTILES_DIR: pmtilesDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY,
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1", BASEMAP_BUILD_THREADS: "3", ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`
    const server: Server = {
        base,
        call: async (method, p, body, key = true) => {
            const res = await fetch(`${base}${p}`, {
                method,
                headers: { ...(key ? { Authorization: `Bearer ${KEY}` } : {}), ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
                body: body === undefined ? undefined : JSON.stringify(body),
            })
            const raw = Buffer.from(await res.arrayBuffer())
            let json: any = null
            try { json = JSON.parse(raw.toString("utf-8")) } catch { /* binary */ }
            return { status: res.status, json, raw }
        },
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(500)
        }
        return await fn(server)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
}

/** The parts of a built row that are checked (excluding times and job_uid). */
const rowView = (row: any) => row ? {
    status: row.status, error_message: row.error_message ?? null, tile_url: row.tile_url, min_zoom: row.min_zoom, max_zoom: row.max_zoom,
    tiles_total: Number(row.tiles_total), tiles_done: Number(row.tiles_done), tile_count: Number(row.tile_count), tile_contents: Number(row.tile_contents),
    contents_fewer_than_tiles: Number(row.tile_contents) < Number(row.tile_count), has_bytes: Number(row.bytes) > 0,
} : null
const errorView = (r: { status: number, json: any }) => ({ status: r.status, reason: r.json?.reason ?? null })
/** Files in the storage location (inside .basemaps/<id>/). */
const localFiles = (id: string) => {
    const dir = path.join(pmtilesDir, ".basemaps", id)
    return existsSync(dir) ? readdirSync(dir).length : 0
}

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(TABLES(KZ))
    await admin.query(TABLES(SECRET))
    await admin.query(`GRANT USAGE ON SCHEMA ${KZ} TO ${APP}; GRANT SELECT ON ALL TABLES IN SCHEMA ${KZ} TO ${APP}; GRANT USAGE ON SCHEMA ${SECRET} TO ${APP}`)

    const out: Record<string, unknown> = {}
    await withServer({}, async s => {
        const build = (body: unknown, key = true, id = "zz_blank") => s.call("POST", `/basemaps/${id}/build`, body, key)
        out["00 key"] = {
            "POST without a key is 401": (await build(BODY, false)).status,
        }
        out["01 body validation"] = {
            "unknown key": errorView(await build({ ...BODY, sql: "SELECT 1" })),
            "layer id format": errorView(await build({ ...BODY, layers: [{ ...LAYERS[0], id: "State-1" }] })),
            "unknown kind": errorView(await build({ ...BODY, layers: [{ ...LAYERS[0], kind: "line" }] })),
            "original boundaries on a point layer": errorView(await build({ ...BODY, layers: [{ ...LAYERS[2], detail: { source: "zz.detail", minzoom: 11 } }] })),
            "zoom above 14": errorView(await build({ ...BODY, layers: [{ ...LAYERS[0], maxzoom: 15 }] })),
            "minzoom of the original boundaries is out of range": errorView(await build({ ...BODY, layers: [{ ...LAYERS[1], detail: { source: "zz.detail", minzoom: 3 } }] })),
            "duplicate layer id": errorView(await build({ ...BODY, layers: [LAYERS[0], LAYERS[0]] })),
            "schema format": errorView(await build({ ...BODY, schema: "a.b" })),
            "no layers": errorView(await build({ ...BODY, layers: [] })),
            "basemap id format": errorView(await build(BODY, true, "Bad-Id")),
            "destination not registered": errorView(await build({ ...BODY, destination: "nowhere" })),
        }
        out["02 unreadable"] = {
            "missing schema": errorView(await build({ ...BODY, schema: `${P}none` })),
            "table without SELECT granted": errorView(await build({ ...BODY, schema: SECRET })),
            "different prefix (no table)": errorView(await build({ ...BODY, prefix: "other_" })),
        }

        const first = await build(BODY)
        const firstRow = first.json?.rows?.[0]
        out["03 build"] = { status: first.status, row: rowView(firstRow), files: localFiles("zz_blank") }
        const file = await s.call("GET", "/basemaps/zz_blank/latest.pmtiles", undefined, false)
        out["04 fetchable without a key"] = { status: file.status, length_matches_row: file.raw.length === Number(firstRow?.bytes) }
        const pm = readPmtiles(file.raw)
        out["05 PMTiles header and metadata"] = {
            ..._.omit(pm.header, ["rootOffset", "rootLength", "metadataOffset", "metadataLength", "leafOffset", "leafLength", "dataOffset"]),
            metadata: pm.metadata,
        }
        // The file the writer makes passes the check used for ready-made files (basemap_check.ts; broken files are in basemap_package.ts)
        const saved = path.join(configDir, "saved.pmtiles")
        writeFileSync(saved, file.raw)
        out["05b passes the check of ready-made files"] = await CheckBasemapPmtiles(saved, {
            basemap_id: "zz_blank", sha256: createHash("sha256").update(file.raw).digest("hex"), bytes: Number(firstRow.bytes), tile_count: Number(firstRow.tile_count),
            min_zoom: firstRow.min_zoom, max_zoom: firstRow.max_zoom, layers: LAYERS.map(l => l.id),
        }) ?? "ok"
        const at = (z: number, lon: number, lat: number) => {
            const t = tileOf(z, lon, lat)
            const body = pm.tile(t.z, t.x, t.y)
            return { tile: `${t.z}/${t.x}/${t.y}`, layers: body ? decodeMvt(body) : null }
        }
        out["06 tiles"] = {
            "z2 (state only)": at(2, 139.75, 35.65),
            "z5 (state and county; master geometry)": at(5, 139.75, 35.65),
            "z9 (county_label too)": at(9, 139.75, 35.65),
            "z12 (county uses the original boundaries)": at(12, 139.75, 35.65),
            "corner of C3 at z10 (master geometry, so no C3)": at(10, 139.795, 35.695),
            "corner of C3 at z14 (original boundaries, so C3 appears)": at(14, 139.795, 35.695),
            "inside C1 at z14 (the contents merge into one)": at(14, 139.71, 35.61),
            "original boundary of C0 at z14 (a code with no row valid at that date does not appear)": at(14, 139.705, 35.695),
            "outside the range (none)": at(10, 140.5, 36.5),
        }

        // Boundary line layer (C1 and C2 are two boxes side by side east-west; C3 is inside the north-east corner of C2, so it comes from the source boundary at z11).
        const lines = await build({ ...BODY, layers: [{ ...LAYERS[1], id: "county_boundary", kind: "boundary" }] }, true, "zz_lines")
        const linesPm = readPmtiles((await s.call("GET", "/basemaps/zz_lines/latest.pmtiles", undefined, false)).raw)
        const linesAt = (z: number, lon: number, lat: number) => {
            const t = tileOf(z, lon, lat)
            const body = linesPm.tile(t.z, t.x, t.y)
            return { tile: `${t.z}/${t.x}/${t.y}`, layers: body ? decodeMvt(body) : null, lines: body ? lineStats(body, "county_boundary") : null }
        }
        out["06b boundary line layers"] = {
            status: lines.status,
            "z10 (master geometry; everything fits in one tile)": linesAt(10, 139.75, 35.65),
            "west tile at z11 (original boundaries; lines cut at the tile edge do not appear)": linesAt(11, 139.72, 35.65),
            "inside C1 at z14 (no lines)": linesAt(14, 139.71, 35.61),
        }

        const job = await s.call("GET", `/basemaps/zz_blank/jobs/${firstRow?.job_uid}`)
        out["07 job"] = {
            "with key": { status: job.status, row: rowView(job.json?.rows?.[0]) },
            "without key is 401": (await s.call("GET", `/basemaps/zz_blank/jobs/${firstRow?.job_uid}`, undefined, false)).status,
            "missing job_uid is 404": (await s.call("GET", "/basemaps/zz_blank/jobs/0000000000000000000")).status,
        }

        const second = await build(BODY)
        out["08 rebuild (the previous row and file are removed)"] = {
            status: second.status,
            rows: Number((await admin.query(`SELECT pg_catalog.count(*) AS n FROM ${SCHEMA}.basemap_builds WHERE basemap_id = 'zz_blank'`)).rows[0].n),
            files: localFiles("zz_blank"),
            "previous job_uid is 404": (await s.call("GET", `/basemaps/zz_blank/jobs/${firstRow?.job_uid}`)).status,
        }
        // The process died and the build stopped (the row stays building and the half-written file remains).
        const lost = (await admin.query(`INSERT INTO ${SCHEMA}.basemap_builds (basemap_id, status, request, min_zoom, max_zoom, updated_at)
            VALUES ('zz_blank', 'building', $1::jsonb, 0, 14, pg_catalog.clock_timestamp() - interval '11 minutes') RETURNING id, job_uid`, [JSON.stringify(BODY)])).rows[0]
        writeFileSync(path.join(pmtilesDir, ".basemaps", "zz_blank", `${lost.id}.pmtiles`), "partial")
        const lostJob = await s.call("GET", `/basemaps/zz_blank/jobs/${lost.job_uid}`)
        const filesBefore = localFiles("zz_blank")
        const third = await build(BODY)
        out["08b a build that stopped midway"] = {
            "error from GET jobs": { status: lostJob.status, row_status: lostJob.json?.rows?.[0]?.status, error_message: lostJob.json?.rows?.[0]?.error_message },
            "files before the rebuild": filesBefore,
            "rebuild": { status: third.status, files: localFiles("zz_blank"), "the half-built file was removed": !existsSync(path.join(pmtilesDir, ".basemaps", "zz_blank", `${lost.id}.pmtiles`)) },
        }
        // Ready-made files (PUT /basemaps/:id/file). file.raw is the file of the first build. Whatever fails, the version served before stays.
        const hashOf = (b: Buffer) => createHash("sha256").update(b).digest("hex")
        const fact = {
            sha256: hashOf(file.raw), bytes: file.raw.length, tile_count: Number(firstRow.tile_count), min_zoom: firstRow.min_zoom, max_zoom: firstRow.max_zoom, layers: LAYERS.map(l => l.id),
        }
        const put = async (body: Buffer, header: unknown, { id = "zz_blank", key = true, type = "application/vnd.pmtiles" } = {}) => {
            const res = await fetch(`${s.base}/basemaps/${id}/file`, {
                method: "PUT",
                headers: { ...key ? { Authorization: `Bearer ${KEY}` } : {}, "Content-Type": type, "X-Basemap-File": Buffer.from(JSON.stringify(header)).toString("base64url") },
                body: new Uint8Array(body),
            })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, reason: json?.reason ?? null, message: json?.message ?? null, detail: json?.detail ?? null, row: json?.rows?.[0] }
        }
        const refused = (r: Awaited<ReturnType<typeof put>>) => _.pick(r, ["status", "reason", "message"])
        const served = async (id = "zz_blank") => {
            const r = await s.call("GET", `/basemaps/${id}/latest.pmtiles`, undefined, false)
            return r.status === 200 ? hashOf(r.raw) : r.status
        }
        // Other contents than the first file, so that a replacement is visible
        const other = await build({ ...BODY, layers: [LAYERS[0]] })
        const before = await served()
        const flipped = Buffer.from(file.raw)
        flipped[flipped.length - 1] ^= 1
        const big = Buffer.concat([file.raw, Buffer.alloc(8 * 1024 * 1024)])
        out["08c ready-made file: not accepted"] = {
            "without a key is 401": (await put(file.raw, fact, { key: false })).status,
            "another content type": refused(await put(file.raw, fact, { type: "application/octet-stream" })),
            "no usable header": refused(await put(file.raw, "x")),
            "unknown key in the header": refused(await put(file.raw, { ...fact, path: "/etc/x" })),
            "sha256 format": refused(await put(file.raw, { ...fact, sha256: "x" })),
            "too large": refused(await put(file.raw, { ...fact, bytes: 3 * 1024 ** 3 })),
            "basemap id format": refused(await put(file.raw, fact, { id: "Bad-Id" })),
            "contents changed on the way": refused(await put(flipped, fact)),
            "longer than the header says": refused(await put(big, fact)),
            "shorter than the header says": refused(await put(file.raw.subarray(0, 1000), fact)).reason,
            "file of another basemap": refused(await put(file.raw, fact, { id: "zz_other" })),
            "other layers than the file has": refused(await put(file.raw, { ...fact, layers: ["state"] })),
            "served version unchanged": other.status === 200 && before !== fact.sha256 && await served() === before,
            "nothing served for the other basemap": await served("zz_other"),
            "files": { zz_blank: localFiles("zz_blank"), zz_other: localFiles("zz_other") },
        }
        // The sender goes away in the middle
        await new Promise<void>(resolve => {
            const req = httpRequest(`${s.base}/basemaps/zz_blank/file`, {
                method: "PUT",
                headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/vnd.pmtiles", "Content-Length": file.raw.length, "X-Basemap-File": Buffer.from(JSON.stringify(fact)).toString("base64url") },
            })
            req.on("error", () => resolve())
            req.write(file.raw.subarray(0, 1000), () => setTimeout(() => req.destroy(new Error("gone")), 300))
        })
        const latestRow = async () => (await admin.query(`SELECT status, error_message FROM ${SCHEMA}.basemap_builds WHERE basemap_id = 'zz_blank' ORDER BY id DESC LIMIT 1`)).rows[0]
        for (let i = 0; i < 50 && (await latestRow()).status === "building"; i++) { await sleep(100) }
        out["08d ready-made file: the sender went away"] = { row: await latestRow(), "served version unchanged": await served() === before, files: localFiles("zz_blank") }

        const running = (await admin.query(`INSERT INTO ${SCHEMA}.basemap_builds (basemap_id, status, request, min_zoom, max_zoom) VALUES ('zz_blank', 'building', '{}', 0, 14) RETURNING id, job_uid`)).rows[0]
        const conflict = await put(big, { ...fact, bytes: big.length })
        await admin.query(`DELETE FROM ${SCHEMA}.basemap_builds WHERE id = $1`, [running.id])
        // A row left by a tile-server that stopped while receiving: its job is not handed out (the api would watch it as a build), and it is given up after 5 minutes
        const left = (await admin.query(`INSERT INTO ${SCHEMA}.basemap_builds (basemap_id, status, request, min_zoom, max_zoom, updated_at)
            VALUES ('zz_blank', 'building', '{"ready_made": true, "layers": []}', 0, 14, pg_catalog.clock_timestamp() - interval '4 minutes') RETURNING id`)).rows[0]
        const early = await put(file.raw, fact)
        await admin.query(`UPDATE ${SCHEMA}.basemap_builds SET updated_at = pg_catalog.clock_timestamp() - interval '6 minutes' WHERE id = $1`, [left.id])
        const accepted = await put(file.raw, fact)
        const info = await s.call("GET", "/basemaps/zz_blank/info")
        out["08e ready-made file: accepted"] = {
            "409 while building, with the running job": { status: conflict.status, reason: conflict.reason, same_job: conflict.detail?.job_uid === running.job_uid },
            "409 while another tile-server may be receiving, without a job": { status: early.status, reason: early.reason, job: early.detail?.job_uid ?? null },
            status: accepted.status,
            row: rowView(accepted.row),
            "served now": await served() === fact.sha256,
            rows: Number((await admin.query(`SELECT pg_catalog.count(*) AS n FROM ${SCHEMA}.basemap_builds WHERE basemap_id = 'zz_blank'`)).rows[0].n),
            files: localFiles("zz_blank"),
            "info is what was sent": _.isEqual(info.json?.rows?.[0], fact),
            "info without a key is 401": (await s.call("GET", "/basemaps/zz_blank/info", undefined, false)).status,
            "info of an unknown basemap": (await s.call("GET", "/basemaps/zz_none/info")).status,
        }
        // A file built here is described the same way (its zooms come from the file)
        const rebuilt = await build(BODY)
        const builtInfo = (await s.call("GET", "/basemaps/zz_blank/info")).json?.rows?.[0]
        out["08f info of a build"] = { status: rebuilt.status, ..._.pick(builtInfo, ["tile_count", "min_zoom", "max_zoom", "layers"]), "sha256 is that of the served file": builtInfo?.sha256 === await served() }

        // The api's own calls against this tile-server (basemap_import.ts uses a fake one)
        process.env.TILE_SERVER_INTERNAL_URL = s.base
        process.env.TILE_SERVER_API_KEY = KEY
        const { GetTileBasemapFile, PutTileBasemapFile } = await import("../../src/manager/table_layer")
        const zeros = path.join(configDir, "zeros.pmtiles")
        writeFileSync(zeros, Buffer.alloc(32 * 1024 * 1024))
        const wrong = await PutTileBasemapFile("Bad-Id", { ...fact, bytes: 32 * 1024 * 1024 }, zeros, AbortSignal.timeout(60_000))
        const sent = await PutTileBasemapFile("zz_blank", fact, saved, AbortSignal.timeout(60_000))
        out["08g the api's calls"] = {
            "refused before the file is read (the answer still arrives)": wrong,
            accepted: { status: sent.status, tile_url: "tile_url" in sent ? sent.tile_url : null, "served now": await served() === fact.sha256 },
            "info is what was sent": _.isEqual(await GetTileBasemapFile("zz_blank"), fact),
            "info of an unknown basemap": await GetTileBasemapFile("zz_none"),
        }

        out["09 latest.pmtiles format"] = {
            "unknown basemap": (await s.call("GET", "/basemaps/zz_none/latest.pmtiles", undefined, false)).status,
            "a name other than latest": (await s.call("GET", "/basemaps/zz_blank/1.pmtiles", undefined, false)).status,
        }
        // A row whose file_path was rewritten to point outside the storage location is not served.
        await admin.query(`UPDATE ${SCHEMA}.basemap_builds SET file_path = $1 WHERE basemap_id = 'zz_blank' AND status = 'active'`, [path.join(configDir, "db.yaml")])
        out["10 a file_path outside the storage location is not served"] = (await s.call("GET", "/basemaps/zz_blank/latest.pmtiles", undefined, false)).status
    })
    await withServer({ TILE_SERVER_AUTH: "none" }, async s => {
        out["11 TILE_SERVER_AUTH=none"] = {
            "POST without a key is 401 (requireApiKey)": (await s.call("POST", "/basemaps/zz_blank/build", BODY, false)).status,
            "job without a key is also 401": (await s.call("GET", "/basemaps/zz_blank/jobs/0000000000000000000", undefined, false)).status,
            "PUT file without a key is also 401": (await s.call("PUT", "/basemaps/zz_blank/file", undefined, false)).status,
            "info without a key is also 401": (await s.call("GET", "/basemaps/zz_blank/info", undefined, false)).status,
        }
    })
    return out
}

try {
    const out = await run()
    compareGolden(GOLDEN_PATH, out)
} catch (e) {
    console.error(e)
    console.error(allOutput.slice(-4000))
    process.exitCode = 1
} finally {
    await cleanup()
    await admin.end()
}
