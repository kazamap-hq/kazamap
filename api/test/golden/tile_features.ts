// Golden test for the feature attribute API (point lookup per layer, tile endpoint, map endpoint).
// Starts the real tile-server (tile-server/src/app.ts) as a child process (same shape as tile_strict_cache.ts; Redis is not used).
//
// What it checks
// - Layer point endpoint (`/tiles/:id/features?lng=&lat=&z=`): hit width (radius + drawn size = circle radius (expression) + stroke (attribute), or half the line width),
// style filter and minzoom, `all=true`, `distance=px|m` (-1 inside a polygon), `geometry=true`, longitude wrap-around, out-of-range parameters (422).
// - Layer tile endpoint (`/tiles/:id/:z/:x/:y/features`): all features of the tile (matches the style's visibility; `all=true`).
// - Map endpoint (`/maps/:public_id/features`, tile endpoint): lists from the layers above, with CORS headers (not added to info).
// - Strict mode: layers with a role (can run on the login connection) are returned. A layer without a role returns 403, and so does a map that contains it (same as images).
//
//   cd api && npx tsx test/golden/tile_features.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_features.golden.json")

const P = "golden_tfe_"
const OWNER = `${P}owner`
const APP = `${P}app`
const LOGIN = `${P}login`
const READER = `${P}reader`
const SCHEMA = `${P}tile`
const DATA = `${P}data`
// Strict mode returns 503 for weak keys (under 32 chars, example values), so use a value of 32 chars or more.
const KEY = "golden-tfe-strong-api-key-0123456789abcdef"
const PASSWORDS = { app: "golden-tfe-pass-app-1", login: "golden-tfe-pass-login-2" }

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tfe-"))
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
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [LOGIN, READER, APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_strict_cache.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.app })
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

/** Membership that allows only SET ROLE (on PG16+: WITH INHERIT FALSE, SET TRUE). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

// ---- Coordinates: C is the middle of a z14 tile; shift east-west by screen pixels (z14) ----

const Z = 14
const N = 2 ** Z
const TILE_X = Math.floor((139.0 + 180) / 360 * N)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * N)
const C_LNG = (TILE_X + 0.5) / N * 360 - 180
const C_LAT = Math.atan(Math.sinh(Math.PI * (1 - 2 * (TILE_Y + 0.5) / N))) * 180 / Math.PI
/** Longitude of 1 px on the z14 screen. */
const PX = 360 / (256 * N)
const lngAt = (px: number) => C_LNG + px * PX
/** Latitude of 1 px (z14, near C's latitude; 1 px of longitude x cos, because of Mercator). */
const LAT_PX = PX * Math.cos(C_LAT * Math.PI / 180)
const square = (x0: number, x1: number, half: number) =>
    `ST_MakeEnvelope(${lngAt(x0)}, ${C_LAT - half * LAT_PX}, ${lngAt(x1)}, ${C_LAT + half * LAT_PX}, 4326)`
const vline = (x: number) => `ST_SetSRID(ST_MakeLine(ST_MakePoint(${lngAt(x)}, ${C_LAT - 40 * LAT_PX}), ST_MakePoint(${lngAt(x)}, ${C_LAT + 40 * LAT_PX})), 4326)`
const point = (x: number) => `ST_SetSRID(ST_MakePoint(${lngAt(x)}, ${C_LAT}), 4326)`

const SETUP_SQL = `
CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORDS.login}';
CREATE ROLE ${READER} NOLOGIN;
CREATE SCHEMA ${DATA};
-- points: p1 is at C, hidden is at C (excluded by the style filter), p4 is 15px east, p5 is 19px west (thick edge = stroke 10)
CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, name text, stroke int, geom geometry(Point, 4326));
INSERT INTO ${DATA}.pts VALUES
    (1, 'p1', 2, ${point(0)}), (2, 'hidden', 2, ${point(0)}), (4, 'p4', 2, ${point(15)}), (5, 'p5', 10, ${point(-19)});
-- polygons: A surrounds C (+-20px), B is 23-60px east
CREATE TABLE ${DATA}.polys (id int PRIMARY KEY, name text, geom geometry(Polygon, 4326));
INSERT INTO ${DATA}.polys VALUES (1, 'A', ${square(-20, 20, 20)}), (2, 'B', ${square(23, 60, 20)});
-- line (north-south): near is 7px east (hit by half of width 8 plus 5), far is 12px west (missed)
CREATE TABLE ${DATA}.lines (id int PRIMARY KEY, name text, geom geometry(LineString, 4326));
INSERT INTO ${DATA}.lines VALUES (1, 'near', ${vline(7)}), (2, 'far', ${vline(-12)});
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER};
GRANT SELECT ON ALL TABLES IN SCHEMA ${DATA} TO ${APP}, ${READER};
`

const tiles = (id: string) => [`/tiles/${id}/{z}/{x}/{y}.pbf`]
// Circle radius is a zoom expression (z10 = 2px, z14 = 10px) and the stroke is an attribute (stroke). hidden is removed by the filter.
const CIRCLE = (source: string, sourceLayer: string) => ({
    id: `${sourceLayer}-circle`, type: "circle", source, "source-layer": sourceLayer, filter: ["!=", ["get", "name"], "hidden"],
    paint: { "circle-radius": ["interpolate", ["linear"], ["zoom"], 10, 2, 14, 10], "circle-stroke-width": ["get", "stroke"] },
})
const layerStyle = (id: string, layer: Record<string, unknown>) => ({ version: 8, sources: { src: { type: "vector", tiles: tiles(id) } }, layers: [layer] })

const LAYERS = {
    pts: { id: "golden-tfe-pts", sql: `SELECT id, name, stroke, geom FROM ${DATA}.pts`, style: layerStyle("golden-tfe-pts", CIRCLE("src", "golden-tfe-pts")) },
    polys: {
        id: "golden-tfe-polys", sql: `SELECT id, name, geom FROM ${DATA}.polys`,
        style: layerStyle("golden-tfe-polys", { id: "fill", type: "fill", source: "src", "source-layer": "golden-tfe-polys", minzoom: 13 }),
    },
    lines: {
        id: "golden-tfe-lines", sql: `SELECT id, name, geom FROM ${DATA}.lines`,
        style: layerStyle("golden-tfe-lines", { id: "line", type: "line", source: "src", "source-layer": "golden-tfe-lines", paint: { "line-width": 8 } }),
    },
    // A layer with no style (treated as fully drawn; drawn size 0).
    bare: { id: "golden-tfe-bare", sql: `SELECT id, name, geom FROM ${DATA}.pts`, style: null },
}

// Map: polygons below, points above.
const MAP_STYLE = {
    version: 8,
    sources: { s_polys: { type: "vector", tiles: tiles(LAYERS.polys.id) }, s_pts: { type: "vector", tiles: tiles(LAYERS.pts.id) } },
    layers: [
        { id: "polys-fill", type: "fill", source: "s_polys", "source-layer": LAYERS.polys.id },
        CIRCLE("s_pts", LAYERS.pts.id),
    ],
}

const baseDb = { ...conn, user: APP, password: PASSWORDS.app, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let serial = 0

interface Server {
    base: string
    headers: Record<string, string>
    get: (pathAndQuery: string, headers?: Record<string, string>) => Promise<{ status: number, body: any, headers: Headers }>
}

const withServer = async <T>(db: Record<string, unknown>, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...baseDb, ...db }))
    const cacheDir = path.join(tmp, `cache${++serial}`)
    mkdirSync(cacheDir)
    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c; if (process.env.TFE_LOG) process.stderr.write(c) })
    child.stderr.on("data", c => { output += c; if (process.env.TFE_LOG) process.stderr.write(c) })
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: `Bearer ${KEY}` }
    const server: Server = {
        base, headers,
        get: async (p, h = {}) => {
            const res = await fetch(`${base}${p}`, { headers: h })
            return { status: res.status, body: await res.json().catch(() => null), headers: res.headers }
        },
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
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

const createLayer = async (s: Server, layer: { id: string, sql: string, style: unknown }, extra: Record<string, unknown> = {}) => {
    const res = await fetch(`${s.base}/layers`, {
        method: "POST", headers: { ...s.headers, "Content-Type": "application/json" },
        body: JSON.stringify({ layer_id: layer.id, sql: layer.sql, geom_column: "geom", cache_mode: "direct", mode: "sync", style: layer.style, ...extra }),
    })
    if (!res.ok) { throw new Error(`create ${layer.id}: ${res.status} ${await res.text()}`) }
}

const putMap = async (s: Server, uid: string, style: unknown, layerIds: string[]): Promise<string> => {
    const res = await fetch(`${s.base}/maps/${uid}`, {
        method: "PUT", headers: { ...s.headers, "Content-Type": "application/json" }, body: JSON.stringify({ style, layer_ids: layerIds }),
    })
    const json = await res.json() as any
    if (!res.ok) { throw new Error(`put map ${uid}: ${res.status} ${JSON.stringify(json)}`) }
    return json.rows[0].public_id
}

/** Shapes a response for the golden (features: after layer_id, only name, distance and geometry type; for errors, the reason). */
const summary = (r: { status: number, body: any }) => {
    if (r.status !== 200) { return { status: r.status, reason: r.body?.reason ?? null } }
    return {
        status: r.status,
        features: (r.body.features as any[]).map(f => [
            f.layer_id.replace("golden-tfe-", ""), f.properties.name,
            ...(f.distance !== undefined ? [`d=${f.distance}`] : []),
            ...(f.geometry ? [`${f.geometry.type}`] : []),
        ].join(" ")),
    }
}

const pointQuery = (lng: number, extra = "", z = Z) => `lng=${lng}&lat=${C_LAT}&z=${z}${extra}`

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    await grantSetOnly(READER, LOGIN)   // the login role can SET ROLE to pg_role
    await grantSetOnly(READER, APP)     // the connection user too (simple mode does SET ROLE from the connection user)
    const roles = { [READER]: { user: LOGIN, password: PASSWORDS.login } }

    const out: Record<string, unknown> = {}
    let publicId = ""
    let ptsOnlyId = ""

    out["01 simple mode"] = await withServer({}, async s => {
        // pts and lines have roles (served in strict mode too); polys and bare have no role (403 in strict mode).
        await createLayer(s, LAYERS.pts, { pg_role: READER })
        await createLayer(s, LAYERS.lines, { pg_role: READER })
        await createLayer(s, LAYERS.polys)
        await createLayer(s, LAYERS.bare)
        publicId = await putMap(s, "GTFE-MAP0-0000-0001", MAP_STYLE, [LAYERS.polys.id, LAYERS.pts.id])
        ptsOnlyId = await putMap(s, "GTFE-MAP0-0000-0002", { ...MAP_STYLE, layers: [MAP_STYLE.layers[1]] }, [LAYERS.pts.id])
        const pts = (q: string) => s.get(`/tiles/${LAYERS.pts.id}/features?${q}`).then(summary)
        const tileOf = (id: string, q = "") => s.get(`/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}/features${q}`).then(summary)
        const mapPoint = await s.get(`/maps/${publicId}/features?${pointQuery(C_LNG)}`, { Origin: "https://example.com" })
        const mapInfo = await s.get("/maps/GTFE-MAP0-0000-0001/info", { ...s.headers, Origin: "https://example.com" })
        return {
            "points (circle radius = expression 10px + edge = attribute; default radius 5)": {
                "C (p1 is inside, p4 at 15px <= 5+12, p5 at 19px <= 5+20, hidden excluded by the filter)": await pts(pointQuery(C_LNG, "&distance=px")),
                "radius=0 (15px of p4 exceeds 12; p5 is within 20)": await pts(pointQuery(C_LNG, "&radius=0&distance=px")),
                "all=true (hidden too)": await pts(pointQuery(C_LNG, "&all=true")),
                "distance=m": await pts(pointQuery(C_LNG, "&distance=m")),
                "geometry=true (radius=0)": await pts(pointQuery(C_LNG, "&radius=0&geometry=true")),
                "longitude + 360 wraps around to the same result": await pts(pointQuery(C_LNG + 360, "&distance=px")),
                "longitude - 360 too": await pts(pointQuery(C_LNG - 360, "&distance=px")),
            },
            "line (up to 9px = half of width 8 + 5; near is 7px, far is 12px)": await s.get(`/tiles/${LAYERS.lines.id}/features?${pointQuery(C_LNG, "&distance=px")}`).then(summary),
            "polygons": {
                "C (inside A = -1)": await s.get(`/tiles/${LAYERS.polys.id}/features?${pointQuery(C_LNG, "&distance=px")}`).then(summary),
                "22px east (B is 1px, A is 2px; nearest first)": await s.get(`/tiles/${LAYERS.polys.id}/features?${pointQuery(lngAt(22), "&distance=px")}`).then(summary),
                "z12.5 (outside minzoom 13)": await s.get(`/tiles/${LAYERS.polys.id}/features?${pointQuery(C_LNG, "", 12.5)}`).then(summary),
                "z12.5, all=true": await s.get(`/tiles/${LAYERS.polys.id}/features?${pointQuery(C_LNG, "&all=true", 12.5)}`).then(summary),
            },
            "layer without a style (drawn size 0, no filter; p1 and hidden at radius 5)": await s.get(`/tiles/${LAYERS.bare.id}/features?${pointQuery(C_LNG, "&distance=px")}`).then(summary),
            "tile endpoint": {
                "points (hidden excluded)": await tileOf(LAYERS.pts.id),
                "points, all=true": await tileOf(LAYERS.pts.id, "?all=true"),
                "polygons": await tileOf(LAYERS.polys.id),
            },
            "map": {
                "points (from the point layer above; polygons come after)": summary(mapPoint),
                "CORS": mapPoint.headers.get("access-control-allow-origin"),
                "tile endpoint": await s.get(`/maps/${publicId}/${Z}/${TILE_X}/${TILE_Y}/features`).then(summary),
                "no CORS on info": { status: mapInfo.status, cors: mapInfo.headers.get("access-control-allow-origin") },
            },
            "bad parameters": {
                "no z": await pts(`lng=${C_LNG}&lat=${C_LAT}`),
                "radius=17": await pts(pointQuery(C_LNG, "&radius=17")),
                "distance=km": await pts(pointQuery(C_LNG, "&distance=km")),
                "latitude 86": await s.get(`/tiles/${LAYERS.pts.id}/features?lng=${C_LNG}&lat=86&z=14`).then(summary),
                "tile coordinates out of range": await s.get(`/tiles/${LAYERS.pts.id}/2/9/9/features`).then(r => ({ status: r.status })),
            },
        }
    })

    out["02 strict mode (a layer without a role, and a map containing it, return 403)"] = await withServer({ sql_mode: "strict", roles }, async s => ({
        "layer with a role (points)": await s.get(`/tiles/${LAYERS.pts.id}/features?${pointQuery(C_LNG)}`).then(summary),
        "tile endpoint of the layer with a role": await s.get(`/tiles/${LAYERS.pts.id}/${Z}/${TILE_X}/${TILE_Y}/features`).then(summary),
        "layer without a role (polygons)": await s.get(`/tiles/${LAYERS.polys.id}/features?${pointQuery(C_LNG)}`).then(summary),
        "tile endpoint of the layer without a role": await s.get(`/tiles/${LAYERS.polys.id}/${Z}/${TILE_X}/${TILE_Y}/features`).then(summary),
        "map containing the layer without a role": await s.get(`/maps/${publicId}/features?${pointQuery(C_LNG)}`).then(summary),
        "tile endpoint of the map containing the layer without a role": await s.get(`/maps/${publicId}/${Z}/${TILE_X}/${TILE_Y}/features`).then(summary),
        "map with layers that have roles only": await s.get(`/maps/${ptsOnlyId}/features?${pointQuery(C_LNG)}`).then(summary),
    }))

    await cleanup()
    await admin.end()
    await compareGolden(GOLDEN_PATH, out)
}

await run()
