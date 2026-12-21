// Golden test for whether the SRIDs of a geometry column are uniform (map_configs.srid_uniform).
// Starts the real tile-server (tile-server/src/app.ts) as a child process (same shape as tile_columns.ts; Redis is not used).
//
// For a geometry column without a type modifier (a computed column, UNION ALL, a CTAS table), the tile extent filter used to become a CASE expression, which could not use GiST,
// so it read every row even for an empty tile. When a direct layer is created or its SQL changes, all rows are looked at once, and if there is one SRID, srid_uniform is set to true
// and tiles use the same filter as when there is a type modifier. If SRIDs are mixed it is false and the old behavior stays (`&&` compares silently even when SRIDs are mixed,
// so treating a mixed column as one SRID would drop rows with another SRID).
//
// Fixtures (names start with golden_tsu_; removed before and after)
// - Owner role golden_tsu_owner, connection user golden_tsu_app, schema golden_tsu_tile (created by the migration CLI).
// - Data schema golden_tsu_data: a table of points typed (geometry(Point, 4326)) and a table without a type modifier, mixed (rows in 4326 and 3857).
//
// What it checks
// - srid_uniform: with a type modifier -> true (all rows are not scanned); a computed column (ST_Centroid) or UNION ALL with one SRID -> true; mixed -> false;
// cache -> null (a cache table has a type modifier of 3857); a PATCH that changes the SQL re-evaluates it.
// - The tile contents are the same regardless of srid_uniform (rows of the mixed table are not dropped).
// - When geom_column is omitted and there are several geometry columns, the 3857 column comes first (by type modifier, or by st_srid of one row if there is none); otherwise the first column.
//
//   cd api && npx tsx test/golden/tile_srid_uniform.ts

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
const GOLDEN_PATH = path.join(HERE, "tile_srid_uniform.golden.json")

const P = "golden_tsu_"
const OWNER = `${P}owner`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
const KEY = "golden-tile-key-tsu"
const PASSWORD = "golden-tsu-pass-app-1"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tsu-"))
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

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_columns.ts. */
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

// Every point is in one z10 tile (just east of the x = 0 boundary and just north of the equator; 0 to 39,135 m in 3857).
// mixed has one 4326 row (1) and 3857 rows (2). The first row is 4326, so map_configs.srid is 4326.
const SETUP_SQL = `
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.typed (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO ${DATA}.typed VALUES (1, ST_SetSRID(ST_MakePoint(0.1, 0.1), 4326)), (2, ST_SetSRID(ST_MakePoint(0.2, 0.2), 4326));
CREATE INDEX ON ${DATA}.typed USING gist (geom);
CREATE TABLE ${DATA}.mixed (id int PRIMARY KEY, geom geometry);
INSERT INTO ${DATA}.mixed VALUES (1, ST_SetSRID(ST_MakePoint(0.1, 0.1), 4326)), (2, ST_SetSRID(ST_MakePoint(20000, 20000), 3857)), (3, NULL);
GRANT USAGE ON SCHEMA ${DATA} TO ${APP};
GRANT SELECT ON ALL TABLES IN SCHEMA ${DATA} TO ${APP};
`
const SQL = {
    typed: `SELECT id, geom FROM ${DATA}.typed`,
    computed: `SELECT id, ST_Centroid(geom) AS geom FROM ${DATA}.typed`,
    union: `SELECT id, geom FROM ${DATA}.typed UNION ALL SELECT id + 10, ST_PointOnSurface(geom) FROM ${DATA}.typed`,
    mixed: `SELECT id, geom FROM ${DATA}.mixed`,
}
// How the column is chosen when geom_column is omitted: if there are several geometry columns, the 3857 column comes first; otherwise the first column.
const PICK_SQL = {
    "tsu-pick-typed": `SELECT id, geom, ST_Transform(geom, 3857)::geometry(Point, 3857) AS geom_wm FROM ${DATA}.typed`,
    "tsu-pick-untyped": `SELECT id, geom, ST_Transform(geom, 3857) AS geom_wm FROM ${DATA}.typed`,
    "tsu-pick-none": `SELECT id, ST_Centroid(geom) AS a, ST_PointOnSurface(geom) AS b FROM ${DATA}.typed`,
    "tsu-pick-single": `SELECT id, geom FROM ${DATA}.typed`,
}
const Z = 10
const TILE = { x: 2 ** (Z - 1), y: 2 ** (Z - 1) - 1 }

// ---- Decode MVT (only the feature attributes; same as tile_columns.ts) ----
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
        else if (wire === 1) { out.push({ field, wire, value: Number(buf.readBigInt64LE(pos.i)) }); pos.i += 8 }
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
/** Returns the feature attributes ("key=value") (one layer). */
const decodeMvt = (body: Buffer): string[] => readFields(body).filter(f => f.field === 3).flatMap(layer => {
    const fields = readFields(layer.value as Buffer)
    const keys = fields.filter(f => f.field === 3).map(f => (f.value as Buffer).toString("utf-8"))
    const values = fields.filter(f => f.field === 4).map(f => {
        const v = readFields(f.value as Buffer)[0]
        return v.field === 1 ? (v.value as Buffer).toString("utf-8") : String(v.value)
    })
    return fields.filter(f => f.field === 2).map(feature => {
        const tags = readPacked((readFields(feature.value as Buffer).find(f => f.field === 2)?.value as Buffer) ?? Buffer.alloc(0))
        const props: string[] = []
        for (let i = 0; i + 1 < tags.length; i += 2) { props.push(`${keys[tags[i]]}=${values[tags[i + 1]]}`) }
        return props.sort().join(" ")
    })
}).sort((a, b) => a.localeCompare(b, "en", { numeric: true }))

const baseDb = { ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let allOutput = ""

interface Server {
    create: (id: string, sql: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>
    /** Feature attributes of one z10 tile. */
    tile: (id: string) => Promise<unknown>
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
            return { status: res.status, ...(json?.reason ? { reason: json.reason, message: json.message ?? null } : {}) }
        },
        tile: async id => {
            const res = await fetch(`${base}/tiles/${id}/${Z}/${TILE.x}/${TILE.y}.pbf`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null }
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            return body.length === 0 ? [] : decodeMvt(body)
        },
        patch: async (id, body) => {
            const res = await fetch(`${base}/layers/${encodeURIComponent(id)}`, {
                method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
            })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, ...(json?.reason ? { reason: json.reason, message: json.message ?? null } : {}) }
        },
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

const LAYERS = ["tsu-typed", "tsu-computed", "tsu-union", "tsu-mixed", "tsu-cache"]

/** srid and srid_uniform in map_configs (per layer). */
const sridRows = async () => Object.fromEntries((await admin.query(
    `SELECT layer_id, srid, srid_uniform FROM ${SCHEMA}.map_configs WHERE layer_id = ANY($1) ORDER BY layer_id`, [LAYERS],
)).rows.map(r => [r.layer_id, { srid: r.srid, srid_uniform: r.srid_uniform }]))

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)

    const out: Record<string, unknown> = {}
    await withServer(async s => {
        out["00 create"] = {
            "with type modifier (4326)": await s.create("tsu-typed", SQL.typed),
            "computed column (ST_Centroid; no type modifier, 4326 only)": await s.create("tsu-computed", SQL.computed),
            "UNION ALL (no type modifier, 4326 only)": await s.create("tsu-union", SQL.union),
            "mixed (4326 and 3857)": await s.create("tsu-mixed", SQL.mixed),
            "cache (not checked)": await s.create("tsu-cache", SQL.computed, { cache_mode: "cache" }),
        }
        out["01 srid, srid_uniform"] = await sridRows()
        out["02 tile (all rows are served regardless of srid_uniform)"] = Object.fromEntries(await Promise.all(LAYERS.map(async id => [id, await s.tile(id)])))
        out["03 PATCH that changes the SQL re-evaluates"] = {
            "tsu-computed -> mixed SQL": await s.patch("tsu-computed", { sql: SQL.mixed }),
            "tsu-mixed -> uniform SQL": await s.patch("tsu-mixed", { sql: SQL.computed }),
            "srid, srid_uniform": await sridRows(),
            "tsu-computed tile": await s.tile("tsu-computed"),
            "tsu-mixed tile": await s.tile("tsu-mixed"),
        }
        const pickIds = Object.keys(PICK_SQL)
        const created: Record<string, unknown> = {}
        for (const [id, sql] of Object.entries(PICK_SQL)) { created[id] = await s.create(id, sql, { geom_column: undefined }) }
        out["04 omit geom_column (the 3857 column first; type modifier, or a one-row st_srid if absent)"] = {
            "create": created,
            "geom_column, srid": Object.fromEntries((await admin.query(
                `SELECT layer_id, geom_column, srid, srid_uniform FROM ${SCHEMA}.map_configs WHERE layer_id = ANY($1) ORDER BY layer_id`, [pickIds],
            )).rows.map(r => [r.layer_id, { geom_column: r.geom_column, srid: r.srid, srid_uniform: r.srid_uniform }])),
            "tile": Object.fromEntries(await Promise.all(pickIds.map(async id => [id, await s.tile(id)]))),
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
