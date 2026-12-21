// Golden test for tile simplification (preserveCollapsed) and the margin added to filtering.
// Starts the real tile-server (tile-server/src/app.ts) as a child process, decodes the MVT of tiles, and checks which features remain at which zoom
// (same shape as tile_render_user.ts; Redis is not used).
//
// Fixtures (names start with golden_tsi_; removed before and after)
// - Owner role golden_tsi_owner, connection user golden_tsi_app, schema golden_tsi_tile (created by the migration CLI).
// - Data schema golden_tsi_data: the same 6 features in three tables, in 3857, 4326 (lon/lat) and 32631 (UTM 31N, a projected CRS)
// (to go through the 3 filter paths of tileGeomFilter). They sit just east of the x = 0 (EPSG:3857) tile boundary (the boundary at every zoom with z >= 1).
// small_polygon: a 20 m square (under 1 px at z12 and below; ST_Simplify used to return NULL and drop it)
// short_line: a 20 m line (same)
// margin_point: a point 1 m west of the boundary (outside the tile, inside the margin; it used to miss the filter and be left out)
// margin_polygon: a 20 m square 10 to 30 m west of the boundary (a polygon only inside the margin)
// far_point: a point 1 km west of the boundary (it is inside the margin of 1/16 of the width up to z11; the margin width must be exactly the buffer)
// big_polygon: a 20 km square (shown at every zoom; the margined extent at z0 and z1 must not flip when converted to lon/lat)
//
// What it checks
// - small_polygon and short_line remain at every zoom except z8 and below, where they collapse on the ST_AsMVTGeom grid (1/8 px). They used to disappear at z12 and below.
// Shapes whose extent is smaller than the tolerance are not simplified, so they remain at z9 too, instead of being removed by the grid as a collapsed triangle.
// - margin_point and margin_polygon are included up to z16. far_point is included up to z11 and not from z12.
// - sliver_polygon (a slanted 190 m x 6 m strip) has an extent larger than 1 px, so it is simplified, and at z10 the collapsed shape is removed by the grid. It is then
// redrawn from the shape before simplification, so it remains. At z9, where even the original shape collapses on the grid, it is removed.
// At z8 the extent is under 1 px, so it is not simplified.
// - The same result for the three coordinate systems, and for direct and cache.
//
// simplify: "coverage": the data schema's coverage_3857 has two polygons that share the edge at x = 1200
// (cov_west and cov_east; the shared edge is an irregular zigzag of 99 points with amplitude +-22 m), a 10 m square touching the top edge of cov_west (cov_small), a line (cov_line) and a point (cov_point).
// - By default (st_simplify per polygon), the points that remain on the shared edge may differ between cov_west and cov_east (edge_equal is false at some zooms, which means gaps or overlaps;
// at zooms where a polygon is under 1 px it is not simplified, so they match).
// - With coverage (st_coveragesimplify), the points of the shared edge are the same in both at every zoom (edge_equal is true). Lines and points are output with the default simplification (they used to disappear).
// cov_small remains even at z10, where it collapses under coverage and is removed by the grid, because it is redrawn from the original shape.
// - simplify and simplify_effective in the layer row ("coverage" if the target GEOS is 3.12 or later). An invalid value returns 422.
// - A PATCH with only simplify does not rebuild (the generation stays the same). If it changes, cache_buster goes up and the tiles are redrawn. The same value does not raise it.
// - The "fall back to default" side, when the target GEOS is older than 3.12, cannot be seen in this golden (the dev DB has GEOS 3.13).
//
//   cd api && npx tsx test/golden/tile_simplify.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_simplify.golden.json")

const P = "golden_tsi_"
const OWNER = `${P}owner`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
const KEY = "golden-tile-key-tsi"
const PASSWORD = "golden-tsi-pass-app-1"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tsi-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)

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
    for (const schema of [SCHEMA, CACHE_SCHEMA, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_render_user.ts. */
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

// Features are put in EPSG:3857, and the 4326 and 32631 tables are made by converting them (the rounding on the way back is under 1 mm).
const SETUP_SQL = `
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.shapes_3857 (id int PRIMARY KEY, kind text NOT NULL, geom geometry(Geometry, 3857));
INSERT INTO ${DATA}.shapes_3857 VALUES
    (1, 'small_polygon', ST_MakeEnvelope(100, 100, 120, 120, 3857)),
    (2, 'short_line', ST_SetSRID(ST_MakeLine(ST_MakePoint(100, 100), ST_MakePoint(120, 100)), 3857)),
    (3, 'margin_point', ST_SetSRID(ST_MakePoint(-1, 100), 3857)),
    (4, 'margin_polygon', ST_MakeEnvelope(-30, 100, -10, 120, 3857)),
    (5, 'far_point', ST_SetSRID(ST_MakePoint(-1000, 100), 3857)),
    (6, 'big_polygon', ST_MakeEnvelope(50, 50, 20050, 20050, 3857)),
    (7, 'sliver_polygon', ST_Buffer(ST_SetSRID(ST_MakeLine(ST_MakePoint(1009, 1000), ST_MakePoint(1180, 1090)), 3857), 3, 'quad_segs=2'));
CREATE TABLE ${DATA}.shapes_4326 AS SELECT id, kind, ST_Transform(geom, 4326)::geometry(Geometry, 4326) AS geom FROM ${DATA}.shapes_3857;
CREATE TABLE ${DATA}.shapes_32631 AS SELECT id, kind, ST_Transform(geom, 32631)::geometry(Geometry, 32631) AS geom FROM ${DATA}.shapes_3857;
-- Tiling polygons (for simplify: "coverage"). The jagged shared edge x = 1200 has 99 points at y = 210..1190, amplitude ((i * 37) % 23 - 11) * 2 m (-22..22 m;
-- at z12's tolerance of 19 m some points stay and some drop, at z10's 76 m all drop, at z14's 4.8 m almost all stay). Both polygons hold the same points (a correct coverage).
CREATE TABLE ${DATA}.coverage_3857 (id int PRIMARY KEY, kind text NOT NULL, geom geometry(Geometry, 3857));
-- Both polygons walk the shared edge from the bottom (y = 200) to the top (y = 1200) (cov_west is counterclockwise, cov_east clockwise; mixed directions are fine).
-- The cov_west ring starts in the middle of the jagged edge (at the 50th point): real data has varying start points, and per-polygon st_simplify splits from the start point,
-- so the points kept on the same edge differ from the neighbor's.
WITH zz AS (SELECT array_agg(ST_MakePoint(1200 + (((i * 37) % 23) - 11) * 2, 200 + i * 10) ORDER BY i) AS up FROM generate_series(1, 99) AS i)
INSERT INTO ${DATA}.coverage_3857
SELECT 1, 'cov_west', ST_SetSRID(ST_MakePolygon(ST_MakeLine(up[50:99]
    || ARRAY[ST_MakePoint(1200, 1200), ST_MakePoint(200, 1200), ST_MakePoint(200, 200), ST_MakePoint(1200, 200)] || up[1:50])), 3857) FROM zz
UNION ALL
SELECT 2, 'cov_east', ST_SetSRID(ST_MakePolygon(ST_MakeLine(ARRAY[ST_MakePoint(1200, 1200), ST_MakePoint(2200, 1200), ST_MakePoint(2200, 200), ST_MakePoint(1200, 200)] || up
    || ARRAY[ST_MakePoint(1200, 1200)])), 3857) FROM zz
UNION ALL
SELECT 3, 'cov_small', ST_MakeEnvelope(600, 1200, 610, 1210, 3857)
UNION ALL
SELECT 4, 'cov_line', ST_SetSRID(ST_MakeLine(ST_MakePoint(300, 300), ST_MakePoint(400, 300)), 3857)
UNION ALL
SELECT 5, 'cov_point', ST_SetSRID(ST_MakePoint(500, 500), 3857);
CREATE TABLE ${DATA}.coverage_4326 AS SELECT id, kind, ST_Transform(geom, 4326)::geometry(Geometry, 4326) AS geom FROM ${DATA}.coverage_3857;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP};
GRANT SELECT ON ALL TABLES IN SCHEMA ${DATA} TO ${APP};
`

// The tile that is watched: just east of the x = 0 boundary and just north of the equator (z >= 1; z0 is 0/0/0).
const ZOOMS = [0, 1, 4, 8, 9, 10, 11, 12, 13, 14, 16]
const tileAt = (z: number) => z === 0 ? { x: 0, y: 0 } : { x: 2 ** (z - 1), y: 2 ** (z - 1) - 1 }

// ---- Decode MVT (only the kind and geometry type of the features; protobuf varint and length-delimited are enough) ----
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
/** Decodes an MVT geometry (MoveTo 1, LineTo 2, ClosePath 7; coordinates are zigzag deltas) into a list of points (one per MoveTo). */
const decodeGeometry = (cmds: number[]): Array<Array<[number, number]>> => {
    const parts: Array<Array<[number, number]>> = []
    let x = 0
    let y = 0
    const unzig = (v: number) => (v % 2 === 1 ? -(v + 1) / 2 : v / 2)
    for (let i = 0; i < cmds.length;) {
        const cmd = cmds[i] % 8
        const count = Math.floor(cmds[i] / 8)
        i++
        if (cmd === 7) { continue }
        for (let n = 0; n < count; n++) {
            x += unzig(cmds[i++])
            y += unzig(cmds[i++])
            if (cmd === 1) { parts.push([]) }
            parts[parts.length - 1].push([x, y])
        }
    }
    return parts
}
interface Feature { kind: string, type: string, parts: Array<Array<[number, number]>> }
/** Features per layer (kind, geometry type, points). */
const decodeMvtFeatures = (body: Buffer): Record<string, Feature[]> => {
    const out: Record<string, Feature[]> = {}
    for (const layer of readFields(body).filter(f => f.field === 3)) {
        const fields = readFields(layer.value as Buffer)
        const name = (fields.find(f => f.field === 1)!.value as Buffer).toString("utf-8")
        const keys = fields.filter(f => f.field === 3).map(f => (f.value as Buffer).toString("utf-8"))
        const values = fields.filter(f => f.field === 4).map(f => {
            const v = readFields(f.value as Buffer)[0]
            return v.field === 1 ? (v.value as Buffer).toString("utf-8") : String(v.value)
        })
        const items: Feature[] = []
        for (const feature of fields.filter(f => f.field === 2)) {
            const ff = readFields(feature.value as Buffer)
            const tags = readPacked((ff.find(f => f.field === 2)?.value as Buffer) ?? Buffer.alloc(0))
            const type = ff.find(f => f.field === 3)?.value as number
            let kind = "?"
            for (let i = 0; i + 1 < tags.length; i += 2) { if (keys[tags[i]] === "kind") { kind = values[tags[i + 1]] } }
            const geometry = readPacked((ff.find(f => f.field === 4)?.value as Buffer) ?? Buffer.alloc(0))
            items.push({ kind, type: GEOM_TYPES[type] ?? String(type), parts: decodeGeometry(geometry) })
        }
        out[name] = items.sort((a, b) => a.kind.localeCompare(b.kind))
    }
    return out
}
/** Returns "kind(geometry)" per layer, in kind order. */
const decodeMvt = (body: Buffer): Record<string, string[]> =>
    Object.fromEntries(Object.entries(decodeMvtFeatures(body)).map(([name, features]) => [name, features.map(f => `${f.kind}(${f.type})`).sort()]))

/**
  * How to look at coverage polygons: in addition to the kind order, the number of points of cov_west and cov_east, and the number of points left on the shared edge (the band x = 1200 +- 30 m in world coordinates) and whether both are the same.
  * Tile coordinates are (world x - tile west edge) x 4096 / tile width.
 */
const coverageView = (features: Feature[], z: number): Record<string, unknown> => {
    const size = 40075016.685578488 / 2 ** z
    const xmin = -20037508.342789244 + tileAt(z).x * size
    // The band is at least +-1 in tile coordinates (at zoomed-out levels 60 m is less than 1 unit).
    const center = (1200 - xmin) * 4096 / size
    const band = [Math.min((1170 - xmin) * 4096 / size, center - 1), Math.max((1230 - xmin) * 4096 / size, center + 1)]
    const edgeOf = (kind: string): Set<string> | null => {
        const f = features.find(f => f.kind === kind)
        if (!f) { return null }
        return new Set(f.parts.flat().filter(([x]) => x >= band[0] && x <= band[1]).map(([x, y]) => `${x},${y}`))
    }
    const west = edgeOf("cov_west")
    const east = edgeOf("cov_east")
    const points = (kind: string) => features.find(f => f.kind === kind)?.parts.flat().length ?? null
    return {
        kinds: features.map(f => `${f.kind}(${f.type})`).sort(),
        cov_west_points: points("cov_west"),
        cov_east_points: points("cov_east"),
        edge_points: [west?.size ?? null, east?.size ?? null],
        edge_equal: west && east ? west.size === east.size && [...west].every(p => east.has(p)) : null,
    }
}

const baseDb = { ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let allOutput = ""

interface Server {
    create: (id: string, sql: string, extra?: Record<string, unknown>) => Promise<{ status: number, reason?: string }>
    /** Features per zoom (the layer name is layer_id). */
    tiles: (id: string) => Promise<Record<string, unknown>>
    /** How to look at coverage polygons per zoom (coverageView). */
    coverageTiles: (id: string) => Promise<Record<string, unknown>>
    /** simplify and simplify_effective of the layer row (GET /layers?ids=). */
    simplifyOf: (id: string) => Promise<Record<string, unknown>>
    /** PATCH /layers/:id. The row's simplify, cache_buster, and whether a generation is being built. */
    patch: (id: string, body: Record<string, unknown>) => Promise<Record<string, unknown>>
}

/** Writes db.yaml, starts tile-server, runs fn, then stops it. */
const withServer = async <T>(fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    const cacheDir = path.join(tmp, "cache")
    mkdirSync(cacheDir)
    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: `Bearer ${KEY}` }
    const server: Server = {
        create: async (id, sql, extra = {}) => {
            const res = await fetch(`${base}/layers`, {
                method: "POST",
                headers: { ...headers, "Content-Type": "application/json" },
                body: JSON.stringify({ layer_id: id, sql, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra }),
            })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
        },
        tiles: async id => tilesWith(id, body => decodeMvt(body)[id] ?? []),
        coverageTiles: async id => tilesWith(id, (body, z) => coverageView(decodeMvtFeatures(body)[id] ?? [], z)),
        simplifyOf: async id => {
            const res = await fetch(`${base}/layers?ids=${encodeURIComponent(id)}`, { headers })
            const json = await res.json().catch(() => null) as any
            const row = json?.rows?.[0] ?? {}
            return { status: res.status, simplify: row.simplify ?? null, simplify_effective: row.simplify_effective ?? null }
        },
        patch: async (id, body) => {
            // The first cache_buster value is random, so record the difference before and after.
            const cacheBuster = async () => {
                const r = await fetch(`${base}/layers?ids=${encodeURIComponent(id)}`, { headers })
                return Number(((await r.json().catch(() => null)) as any)?.rows?.[0]?.cache_buster)
            }
            const before = await cacheBuster()
            const res = await fetch(`${base}/layers/${encodeURIComponent(id)}`, {
                method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
            })
            const json = await res.json().catch(() => null) as any
            const row = json?.rows?.[0] ?? {}
            return {
                status: res.status, ...(json?.reason ? { reason: json.reason } : {}),
                simplify: row.simplify ?? null, simplify_effective: row.simplify_effective ?? null,
                cache_buster_raised_by: (await cacheBuster()) - before, building: row.building ?? null,
            }
        },
    }
    const tilesWith = async (id: string, decode: (body: Buffer, z: number) => unknown) => {
        const out: Record<string, unknown> = {}
        for (const z of ZOOMS) {
            const { x, y } = tileAt(z)
            const res = await fetch(`${base}/tiles/${id}/${z}/${x}/${y}.pbf`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                out[`z${z}`] = { status: res.status, reason: json?.reason ?? null }
                continue
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            out[`z${z}`] = body.length === 0 ? [] : decode(body, z)
        }
        return out
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers }).then(r => r.ok, () => false)) { break }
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

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)

    const out: Record<string, unknown> = {}
    await withServer(async s => {
        const sqlOf = (srid: number) => `SELECT id, kind, geom FROM ${DATA}.shapes_${srid}`
        out["00 create"] = {
            "3857 (direct)": await s.create("tsi-3857", sqlOf(3857)),
            "4326 (direct. lon/lat: the extent is transformed for comparison)": await s.create("tsi-4326", sqlOf(4326)),
            "32631 (direct. projected CRS: the geometry is converted to 3857 for comparison)": await s.create("tsi-32631", sqlOf(32631)),
            "4326 (cache. cache table is 3857)": await s.create("tsi-4326-cache", sqlOf(4326), { cache_mode: "cache" }),
        }
        out["01 3857 (direct)"] = await s.tiles("tsi-3857")
        out["02 4326 (direct)"] = await s.tiles("tsi-4326")
        out["03 32631 (direct)"] = await s.tiles("tsi-32631")
        out["04 4326 (cache)"] = await s.tiles("tsi-4326-cache")

        // simplify: "coverage"
        const covOf = (srid: number) => `SELECT id, kind, geom FROM ${DATA}.coverage_${srid}`
        out["10 create tiling polygons"] = {
            "default (3857, direct)": await s.create("tsi-cov-default", covOf(3857)),
            "coverage (3857, direct)": await s.create("tsi-cov", covOf(3857), { simplify: "coverage" }),
            "coverage (4326, cache)": await s.create("tsi-cov-4326-cache", covOf(4326), { simplify: "coverage", cache_mode: "cache" }),
            "invalid value gives 422": await s.create("tsi-cov-bad", covOf(3857), { simplify: "nope" }),
            "null means default": await s.create("tsi-cov-null", covOf(3857), { simplify: null }),
        }
        out["11 simplify on the layer row"] = {
            "tsi-cov-default": await s.simplifyOf("tsi-cov-default"),
            "tsi-cov": await s.simplifyOf("tsi-cov"),
            "tsi-cov-4326-cache": await s.simplifyOf("tsi-cov-4326-cache"),
            "tsi-cov-null": await s.simplifyOf("tsi-cov-null"),
        }
        out["12 default (st_simplify per polygon; shared edge points may differ between the two)"] = await s.coverageTiles("tsi-cov-default")
        out["13 coverage (3857, direct; shared edge points are the same in both; lines and points are served as by default)"] = await s.coverageTiles("tsi-cov")
        out["14 coverage (4326, cache)"] = await s.coverageTiles("tsi-cov-4326-cache")

        // A PATCH with only simplify (settings only; no rebuild, but cache_buster goes up). The generation count must not change.
        const generations = async () => Object.fromEntries((await admin.query(
            `SELECT layer_id, pg_catalog.max(generation) AS g FROM ${SCHEMA}.materialized_queries WHERE layer_id = ANY($1) GROUP BY layer_id ORDER BY layer_id`,
            [["tsi-cov-default", "tsi-cov-4326-cache"]])).rows.map(r => [r.layer_id, Number(r.g)]))
        const generationsBefore = await generations()
        out["15 PATCH of simplify only"] = {
            "default -> coverage (cache_buster increases)": await s.patch("tsi-cov-default", { simplify: "coverage" }),
            "same value (does not increase)": await s.patch("tsi-cov-default", { simplify: "coverage" }),
            "unknown value -> 422": await s.patch("tsi-cov-default", { simplify: "nope" }),
            "cache: coverage -> default (not rebuilt)": await s.patch("tsi-cov-4326-cache", { simplify: null }),
        }
        out["15 PATCH of simplify only"] = { ...out["15 PATCH of simplify only"] as object, "generation (before -> after)": { before: generationsBefore, after: await generations() } }
        out["16 tsi-cov-default after PATCH (drawn with coverage)"] = await s.coverageTiles("tsi-cov-default")
        out["17 tsi-cov-4326-cache after PATCH (drawn with default)"] = await s.coverageTiles("tsi-cov-4326-cache")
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
