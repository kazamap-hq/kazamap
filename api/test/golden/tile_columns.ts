// Golden test for the columns carried in tiles (map_configs.columns).
// Starts the real tile-server (tile-server/src/app.ts) as a child process, decodes the MVT of a tile, and checks which attributes are carried
// (same shape as tile_simplify.ts; Redis is not used).
//
// Fixtures (names start with golden_tco_; removed before and after)
// - Owner role golden_tco_owner, connection user golden_tco_app, schema golden_tco_tile (created by the migration CLI).
// - Data schema golden_tco_data: a table feat with two polygons (id, name, secret, pop, geom; EPSG:3857).
//
// What it checks
// - Omitting columns carries every column (the default). With columns, only those columns are carried (the geometry column is carried whether or not it is listed). An empty array carries no attributes.
// - direct and cache give the same result (the cache table keeps all columns; only tile building narrows them).
// - The label points of polygons (label_columns) must be within columns; otherwise 422.
// - A column name that is not in the SQL result returns 422 (on create, on a settings-only PATCH, and on a rebuild PATCH).
// - The layer row shows columns.
// - A PATCH with only columns does not rebuild (the generation stays the same). If it changes, cache_buster goes up and the tiles change. The same value does not raise it. null goes back to all columns.
// - A column used for filtering (params_schema) may be outside columns (rows are filtered but the value is not carried).
//
//   cd api && npx tsx test/golden/tile_columns.ts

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
const GOLDEN_PATH = path.join(HERE, "tile_columns.golden.json")

const P = "golden_tco_"
const OWNER = `${P}owner`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
const KEY = "golden-tile-key-tco"
const PASSWORD = "golden-tco-pass-app-1"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tco-"))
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

// Two polygons (just east of x = 0 and just north of the equator; they fit in one z10 tile).
const SETUP_SQL = `
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.feat (id int PRIMARY KEY, name text, secret text, pop int, geom geometry(Polygon, 3857));
INSERT INTO ${DATA}.feat VALUES
    (1, 'alpha', 's1', 10, ST_MakeEnvelope(1000, 1000, 5000, 5000, 3857)),
    (2, 'beta', 's2', 20, ST_MakeEnvelope(8000, 8000, 12000, 12000, 3857));
GRANT USAGE ON SCHEMA ${DATA} TO ${APP};
GRANT SELECT ON ALL TABLES IN SCHEMA ${DATA} TO ${APP};
`
const SQL = `SELECT id, name, secret, pop, geom FROM ${DATA}.feat`
const Z = 10
const TILE = { x: 2 ** (Z - 1), y: 2 ** (Z - 1) - 1 }

// ---- Decode MVT (only the attributes of the features in each layer; protobuf varint and length-delimited are enough) ----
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
/** Returns, per layer, the attributes of its features as "key=value" strings in key order. */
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
            const tags = readPacked((readFields(feature.value as Buffer).find(f => f.field === 2)?.value as Buffer) ?? Buffer.alloc(0))
            const props: string[] = []
            for (let i = 0; i + 1 < tags.length; i += 2) { props.push(`${keys[tags[i]]}=${values[tags[i + 1]]}`) }
            return props.sort().join(" ") || "(no attributes)"
        }).sort()
    }
    return out
}

const baseDb = { ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let allOutput = ""

interface Server {
    create: (id: string, extra?: Record<string, unknown>) => Promise<Record<string, unknown>>
    /** Attributes per layer of one z10 tile (query is the ?q_... filter). */
    tile: (id: string, query?: string) => Promise<unknown>
    /** columns and label_columns of the layer row (GET /layers?ids=). */
    rowOf: (id: string) => Promise<Record<string, unknown>>
    /** PATCH /layers/:id. The row's columns and how much cache_buster went up. */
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
    const cacheBuster = async (id: string) => {
        const r = await fetch(`${base}/layers?ids=${encodeURIComponent(id)}`, { headers })
        return Number(((await r.json().catch(() => null)) as any)?.rows?.[0]?.cache_buster)
    }
    const server: Server = {
        create: async (id, extra = {}) => {
            const res = await fetch(`${base}/layers`, {
                method: "POST",
                headers: { ...headers, "Content-Type": "application/json" },
                body: JSON.stringify({ layer_id: id, sql: SQL, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra }),
            })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, ...(json?.reason ? { reason: json.reason, message: json.message ?? null } : {}) }
        },
        tile: async (id, query = "") => {
            const res = await fetch(`${base}/tiles/${id}/${Z}/${TILE.x}/${TILE.y}.pbf${query}`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null }
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            return body.length === 0 ? {} : decodeMvt(body)
        },
        rowOf: async id => {
            const res = await fetch(`${base}/layers?ids=${encodeURIComponent(id)}`, { headers })
            const row = ((await res.json().catch(() => null)) as any)?.rows?.[0] ?? {}
            return { status: res.status, columns: row.columns ?? null, label_columns: row.label_columns ?? null }
        },
        patch: async (id, body) => {
            // The first cache_buster value is random, so record the difference before and after.
            const before = await cacheBuster(id)
            const res = await fetch(`${base}/layers/${encodeURIComponent(id)}`, {
                method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
            })
            const json = await res.json().catch(() => null) as any
            const row = json?.rows?.[0] ?? {}
            return {
                status: res.status, ...(json?.reason ? { reason: json.reason, message: json.message ?? null } : {}),
                columns: row.columns ?? null, cache_buster_raised_by: (await cacheBuster(id)) - before,
            }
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

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)

    const out: Record<string, unknown> = {}
    await withServer(async s => {
        out["00 create"] = {
            "columns omitted (all columns)": await s.create("tco-all"),
            "id, name (direct)": await s.create("tco-narrow", { columns: ["name", "id", "name"] }),
            "name (cache)": await s.create("tco-cache", { columns: ["name"], cache_mode: "cache" }),
            "empty array (no attributes)": await s.create("tco-empty", { columns: [] }),
            "the geometry column may be listed": await s.create("tco-geom", { columns: ["geom", "pop"] }),
            "label columns are inside columns (name)": await s.create("tco-label", { columns: ["id", "name"], label_columns: ["name"] }),
            "column not in the result -> 422": await s.create("tco-unknown", { columns: ["id", "nope"] }),
            "label column outside columns -> 422": await s.create("tco-label-out", { columns: ["id"], label_columns: ["name"] }),
            "wrong shape -> 422": await s.create("tco-bad", { columns: "id" }),
            "filter column (secret) may be outside columns": await s.create("tco-filter", {
                columns: ["id"], params_schema: { secret: { column: "secret", type: "text", operators: ["eq"] } },
            }),
        }
        out["01 tiles"] = {
            "tco-all": await s.tile("tco-all"),
            "tco-narrow": await s.tile("tco-narrow"),
            "tco-cache": await s.tile("tco-cache"),
            "tco-empty": await s.tile("tco-empty"),
            "tco-geom": await s.tile("tco-geom"),
            "tco-label (the :label layer also has name only)": await s.tile("tco-label"),
            "tco-filter (?q_secret=s2: rows are filtered, secret is not included)": await s.tile("tco-filter", "?q_secret=s2"),
        }
        out["02 layer rows"] = {
            "tco-all": await s.rowOf("tco-all"),
            "tco-narrow (sorted, duplicates removed)": await s.rowOf("tco-narrow"),
            "tco-empty": await s.rowOf("tco-empty"),
            "tco-label": await s.rowOf("tco-label"),
        }

        // A PATCH with only columns (settings only; no rebuild, but cache_buster goes up). The generation count must not change.
        const generations = async () => Object.fromEntries((await admin.query(
            `SELECT layer_id, pg_catalog.max(generation) AS g FROM ${SCHEMA}.materialized_queries WHERE layer_id = ANY($1) GROUP BY layer_id ORDER BY layer_id`,
            [["tco-all", "tco-cache", "tco-label"]])).rows.map(r => [r.layer_id, Number(r.g)]))
        const generationsBefore = await generations()
        const patched: Record<string, unknown> = {
            "all columns -> id, pop (cache_buster goes up)": await s.patch("tco-all", { columns: ["pop", "id"] }),
            "same value (does not go up)": await s.patch("tco-all", { columns: ["id", "pop"] }),
            "column not in the result -> 422": await s.patch("tco-all", { columns: ["nope"] }),
            "dropping the label column (name) -> 422": await s.patch("tco-label", { columns: ["id"] }),
            "drop together with the label columns": await s.patch("tco-label", { columns: ["id"], label_columns: null }),
            "moving only the label columns outside columns -> 422": await s.patch("tco-label", { label_columns: ["secret"] }),
            "cache: name -> secret": await s.patch("tco-cache", { columns: ["secret"] }),
        }
        patched["generation (before -> after)"] = { before: generationsBefore, after: await generations() }
        out["03 PATCH of columns only"] = patched
        out["04 tiles after PATCH"] = {
            "tco-all (id, pop)": await s.tile("tco-all"),
            "tco-label (id only, no :label layer)": await s.tile("tco-label"),
            "tco-cache (secret)": await s.tile("tco-cache"),
        }
        out["05 back to all columns (null)"] = {
            patch: await s.patch("tco-all", { columns: null }),
            tile: await s.tile("tco-all"),
        }
        out["06 PATCH that rebuilds (changes the SQL)"] = {
            "a columns entry (pop) disappears from the SQL -> 422": await s.patch("tco-geom", { sql: `SELECT id, name, geom FROM ${DATA}.feat` }),
            "change columns together": await s.patch("tco-geom", { sql: `SELECT id, name, geom FROM ${DATA}.feat`, columns: ["name"] }),
            "tile": await s.tile("tco-geom"),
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
