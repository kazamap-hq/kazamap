// Golden test that tile-server's multi-DB setup does not mix tenants up (separation of cache, jobs and periodic work).
// Starts the real tile-server (tile-server/src/app.ts) as a child process with Redis (GOLDEN_TILE_REDIS_URL; default redis://localhost:6381/13; same as tile_races.ts; FLUSHDB at the start and end)
// and calls the tile-server HTTP API directly.
//
// Fixtures (names start with golden_ti_; removed before and after)
// - default (db.yaml): schema golden_ti_tile in the golden DB.
// - Tenants city-a and city-b (servers.yaml): schemas with the same name golden_ti_tile in DBs golden_ti_a and golden_ti_b.
// - A table of points golden_ti_data.pts in each DB.
// - Layers with the **same layer_id** in three places (same-id for direct, same-cache for cache). The SQL puts a per-place marker (D, A, B) into an attribute
// (if the Redis meta or the local LRU were mixed up, the SQL of another place, i.e. its marker, would show up in the tile). The memory cache and the local meta LRU are also enabled.
//
// What it checks
// - Tiles run with each place's SQL and DB (the second request comes from the cache, and is still not mixed up).
// - The Redis meta keys and the LocalFS locations are separated per place (default as before; tenants are @<tenant>~<connection marker>).
// - Rebuild jobs for the cache layers run in all three places (jobIds do not collide), and a refresh raises only the generation of the place where it was queued.
// - PMTiles export files are separated per place, and GET /pmtiles returns each place's contents.
// - A row's file_path pointing outside the storage location (servers.yaml, default's export, ..) is not served.
// - A request without a key can use only destinations with keyless: true.
// - Deleting a layer in one place keeps the tiles, meta and LocalFS of the same layer_id in other places.
// - Even if city-a's DB is stopped, default and city-b keep serving new tiles.
// - The temporary [SECURITY] warning does not appear.
//
//   cd api && npx tsx test/golden/tile_tenant_isolation.ts

import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_tenant_isolation.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")

const P = "golden_ti_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const KEY = "golden-tile-key-ti-admin"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

/** The DB, role, URL prefix and SQL marker of default and of each tenant. */
const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: "golden-ti-pass-default-1", prefix: "", label: "D" },
    a: { database: `${P}a`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-ti-pass-a-2", prefix: "/v1/city-a", label: "A" },
    b: { database: `${P}b`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-ti-pass-b-3", prefix: "/v1/city-b", label: "B" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const SITE_LIST: [string, Site][] = [["default", SITES.default], ["city-a", SITES.a], ["city-b", SITES.b]]
const dbOf = (s: Site) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner })

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ti-"))
const configDir = path.join(tmp, "config")
const cacheDir = path.join(tmp, "cache")
const pmtilesDir = path.join(tmp, "pmtiles")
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
const redis = new Redis({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) })

/** Connects to the DB as su and runs fn (for DBs other than the golden DB). */
const withSiteAdmin = async <T>(s: Site, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    if (s.database === DEFAULT_DB) { return fn(admin) }
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${s.database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const s of [SITES.a, SITES.b]) {
        await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(s.database)} ALLOW_CONNECTIONS true`).catch(() => undefined)
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`)
    }
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const s of Object.values(SITES)) {
        for (const role of [s.app, s.owner]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
}

/** Creates the tile-server schema in the DB (migration CLI; same shape as tile_tenants.ts) and puts a table of points. */
const prepareSite = async (s: Site) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withSiteAdmin(s, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: SCHEMA, user: s.app, createUserPassword: s.password })
        await c.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole ${s.database}: ${prepared.reason}`) }
    })
    const dir = path.join(tmp, `migrate-${s.database}`)
    mkdirSync(dir)
    writeFileSync(path.join(dir, "db.yaml"), yaml.dump(dbOf(s)))
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: dir, PGPASSFILE: pgpass, REDIS_URL: "", DATABASE_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate ${s.database} exited ${r}`) }
    await withSiteAdmin(s, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts TO ${s.app};
        GRANT USAGE, CREATE ON SCHEMA ${pg.escapeIdentifier(`${SCHEMA}_cache`)} TO ${s.app};
    `))
}

// Puts the place marker, and which DB and user the query ran as, into the tile as an attribute string.
const whoSql = (s: Site) => `SELECT id, 'ti[${s.label}:' || current_database() || '/' || current_user || ']' AS who, geom FROM ${DATA}.pts`

// The tile that contains the points (lon 139.01 to 139.05, lat 35). z changes per call so that tiles not in the cache are built.
const tileXY = (z: number) => ({
    x: Math.floor((139.03 + 180) / 360 * 2 ** z),
    y: Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** z),
})

const SERVERS = {
    "city-a": { db: dbOf(SITES.a), auth: "none" },
    "city-b": { db: dbOf(SITES.b), auth: "none" },
}

/** Contents of a directory (up to 2 levels; to see how locations are separated). */
const listDir = (dir: string, depth = 2): string[] => {
    if (!existsSync(dir)) { return [] }
    return readdirSync(dir, { withFileTypes: true }).flatMap(e =>
        e.isDirectory() && depth > 1 ? [e.name + "/", ...listDir(path.join(dir, e.name), depth - 1).map(n => `${e.name}/${n}`)] : [e.isDirectory() ? `${e.name}/` : e.name]).sort()
}

let allOutput = ""

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of [SITES.a, SITES.b]) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const s of Object.values(SITES)) { await prepareSite(s) }
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(SERVERS))
    // Destinations usable without a key (keyless: true).
    mkdirSync(path.join(tmp, "out"))
    writeFileSync(path.join(configDir, "destinations.yaml"), yaml.dump({ "golden-open": { type: "dir", root: path.join(tmp, "out"), keyless: true } }))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))

    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_render_user.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, PMTILES_DIR: pmtilesDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "",
            MEMORY_CACHE_MAX_BYTES: String(16 * 1024 * 1024), LAYER_META_LOCAL_TTL_SECONDS: "60", TILE_PREFETCH_ENABLED: "false",
            DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`

    const call = async (method: string, urlPath: string, body?: unknown): Promise<{ status: number, json: any }> => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { Authorization: `Bearer ${KEY}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TI_LOG && !res.ok) { console.log(method, urlPath, res.status, JSON.stringify(json)) }
        return { status: res.status, json }
    }
    const create = async (s: Site, id: string, extra: Record<string, unknown> = {}) => {
        const r = await call("POST", `${s.prefix}/layers`, { layer_id: id, sql: whoSql(s), geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra })
        return { status: r.status, ...(r.json?.reason ? { reason: r.json.reason } : {}) }
    }
    const tile = async (s: Site, id: string, z = 10) => {
        const { x, y } = tileXY(z)
        const res = await fetch(`${base}${s.prefix}/tiles/${id}/${z}/${x}/${y}.pbf`)
        if (!res.ok) {
            const json = await res.json().catch(() => null) as any
            return { status: res.status, reason: json?.reason ?? null }
        }
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
        return { status: res.status, who: [...new Set(body.toString("latin1").match(/ti\[[^\]]*\]/g) ?? [])] }
    }
    /** The generation being served (materialized_queries in that place's DB; GET /layers does not return generations). */
    const activeGeneration = (s: Site, id: string) => withSiteAdmin(s, async c =>
        (await c.query(`SELECT generation FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 AND status = 'active'`, [id])).rows[0]?.generation ?? null)
    /** Layer state (GET /layers?ids=) and the generation being served. */
    const layerState = async (s: Site, id: string) => {
        const r = await call("GET", `${s.prefix}/layers?ids=${id}`)
        const row = r.json?.rows?.[0]
        return row ? { status: row.status ?? null, building: row.building, generation: await activeGeneration(s, id) } : { http: r.status, rows: 0 }
    }
    const waitActive = async (s: Site, id: string) => {
        for (let i = 0; i < 120; i++) {
            const st = await layerState(s, id)
            if ("building" in st && st.building === false) { return st }
            await sleep(250)
        }
        return layerState(s, id)
    }
    const perSite = async <T>(fn: (s: Site) => Promise<T>): Promise<Record<string, T>> => {
        const out: Record<string, T> = {}
        for (const [name, s] of SITE_LIST) { out[name] = await fn(s) }
        return out
    }
    // The connection part of the cache marker (`@<tenant>~<16 chars>`) varies by environment, so replace it.
    const norm = (v: string) => v.replace(/~[0-9a-f]{16}/g, "~<destination tag>")
    const metaKeys = async () => (await redis.keys("*layer*")).filter(k => !k.startsWith("bull:")).map(norm).sort()
    const cacheDirs = (depth = 2) => listDir(cacheDir, depth).map(norm)

    const out: Record<string, unknown> = {}
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(500)
        }

        out["01 create the same layer_id in 3 places (direct)"] = await perSite(s => create(s, "same-id"))
        out["02 tiles come from each place's SQL and DB (first time)"] = await perSite(s => tile(s, "same-id"))
        out["03 tiles come from each place's SQL and DB (second time = cached)"] = await perSite(s => tile(s, "same-id"))
        out["04 Redis meta keys"] = await metaKeys()
        out["05 LocalFS locations (first and second level)"] = cacheDirs().filter(n => !/\/[0-9a-f]{16,}/.test(n))

        // Build cache layers asynchronously in three places (rebuild jobs with the same layer_id and generation run in all of them).
        out["06 create cache layers asynchronously"] = await perSite(async s => {
            const r = await call("POST", `${s.prefix}/layers`, { layer_id: "same-cache", sql: whoSql(s), geom_column: "geom", cache_mode: "cache", mode: "async" })
            return { status: r.status }
        })
        out["07 all rebuild jobs complete"] = await perSite(s => waitActive(s, "same-cache"))
        out["08 cache tiles"] = await perSite(s => tile(s, "same-cache"))

        // PMTiles: export with the same layer_id and the same generation (1) in default and city-b (it used to write to the same file).
        const exported: Record<string, unknown> = {}
        const pmtilesHash: Record<string, string | number> = {}
        for (const [name, s] of [["default", SITES.default], ["city-b", SITES.b]] as [string, Site][]) {
            const r = await call("POST", `${s.prefix}/layers/same-cache/export/pmtiles`, { min_zoom: 10, max_zoom: 11, mode: "sync" })
            exported[name] = { status: r.status, tile_url: r.json?.rows?.[0]?.tile_url ?? null }
        }
        for (const [name, s] of SITE_LIST) {
            const gen = await activeGeneration(s, "same-cache")
            const res = await fetch(`${base}${s.prefix}/pmtiles/same-cache/${gen}.pmtiles`)
            pmtilesHash[name] = res.ok ? createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex").slice(0, 12) : res.status
        }
        out["09 PMTiles export (same generation)"] = {
            "export": exported,
            "location": listDir(pmtilesDir, 3),
            "default and city-b contents differ": typeof pmtilesHash.default === "string" && typeof pmtilesHash["city-b"] === "string" && pmtilesHash.default !== pmtilesHash["city-b"],
            "city-a (not exported)": pmtilesHash["city-a"],
        }

        // For a tenant with auth: none and no render user, SQL without a key can rewrite tile-server's tables. A row's file_path pointing
        // outside the storage location (servers.yaml, which holds every tenant's DB password, or default's export) is not served.
        const genB = await activeGeneration(SITES.b, "same-cache")
        const defaultFile = listDir(pmtilesDir, 3).find(n => /^same-cache\/.+\.pmtiles$/.test(n))
        const pointB = (filePath: string) => withSiteAdmin(SITES.b, c =>
            c.query(`UPDATE ${SCHEMA}.pmtiles_exports SET file_path = $1 WHERE layer_id = 'same-cache' AND generation = $2 AND status = 'active'`, [filePath, genB]))
        const originalB = await withSiteAdmin(SITES.b, async c =>
            (await c.query(`SELECT file_path FROM ${SCHEMA}.pmtiles_exports WHERE layer_id = 'same-cache' AND generation = $1 AND status = 'active'`, [genB])).rows[0]?.file_path)
        const getB = async () => {
            const res = await fetch(`${base}/v1/city-b/pmtiles/same-cache/${genB}.pmtiles`)
            const body = Buffer.from(await res.arrayBuffer()).toString("latin1")
            return { status: res.status, "password exposed": Object.values(SITES).some(s => body.includes(s.password)) }
        }
        await pointB(path.join(configDir, "servers.yaml"))
        const toServers = await getB()
        await pointB(path.join(pmtilesDir, defaultFile ?? "missing"))
        const toDefault = await getB()
        // path.join folds .., so join with strings (tile-server does realpath).
        await pointB(`${pmtilesDir}/@city-b/same-cache/../../${defaultFile ?? "missing"}`)
        const traversal = await getB()
        await pointB(originalB)
        out["09b a row's file_path pointing outside the location is not served"] = {
            "servers.yaml": toServers,
            "default's export": toDefault,
            "default's export via ..": traversal,
            "served again after restoring": (await getB()).status,
            "log has file_path_outside_pmtiles_dir": allOutput.includes("file_path_outside_pmtiles_dir"),
        }

        // A request without a key can use only destinations with keyless: true (others and unregistered names return 403, so existence is not shown). With a key it works as before (unregistered returns 400).
        const keyless = async (urlPath: string, body: unknown) => {
            const res = await fetch(`${base}${urlPath}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
            const json = await res.json().catch(() => null) as any
            return { status: res.status, reason: json?.reason ?? null }
        }
        out["09c without a key, only keyless: true destinations"] = {
            "export (no key)": await keyless("/v1/city-b/layers/same-cache/export/pmtiles", { min_zoom: 10, max_zoom: 10, destination: "nowhere", mode: "async" }),
            "seed (no key)": await keyless("/v1/city-b/layers/same-cache/seed", { max_zoom: 10, destination: "nowhere", mode: "async" }),
            "auto_pmtiles (no key)": await keyless("/v1/city-b/layers", { layer_id: "dest-keyless", sql: whoSql(SITES.b), geom_column: "geom", cache_mode: "cache", mode: "sync", auto_pmtiles: { max_zoom: 5, destination: "nowhere" } }),
            "export (no key, keyless: true destination)": await keyless("/v1/city-b/layers/same-cache/export/pmtiles", { min_zoom: 10, max_zoom: 10, destination: "golden-open", mode: "async" }),
            "export (with key)": await call("POST", "/v1/city-b/layers/same-cache/export/pmtiles", { min_zoom: 10, max_zoom: 10, destination: "nowhere", mode: "async" }).then(r => ({ status: r.status, reason: r.json?.reason ?? null })),
        }

        const refreshed = await call("POST", "/v1/city-b/layers/same-cache/refresh", { mode: "async" })
        out["10 refresh city-b only (only city-b's generation increases)"] = {
            "refresh": { status: refreshed.status },
            "state afterwards": await perSite(s => waitActive(s, "same-cache")),
            "tile": await perSite(s => tile(s, "same-cache", 11)),
        }

        // Delete city-a's same-id layer: the same layer_id in other places remains.
        const deleted = await call("DELETE", "/v1/city-a/layers/same-id")
        out["11 delete city-a's same-id"] = {
            "delete": { status: deleted.status },
            "tile": await perSite(s => tile(s, "same-id")),
            "Redis meta keys": await metaKeys(),
            "LocalFS location of same-id": cacheDirs(2).filter(n => /(^|\/)same-id\/$/.test(n)),
        }

        // Stop city-a's DB: default and city-b keep serving new tiles (z not in the cache).
        await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(SITES.a.database)} ALLOW_CONNECTIONS false`)
        await admin.query("SELECT pg_catalog.pg_terminate_backend(pid) FROM pg_catalog.pg_stat_activity WHERE datname = $1", [SITES.a.database])
        try {
            out["12 stop city-a's DB"] = {
                "city-a new tile (fails)": await tile(SITES.a, "same-cache", 12).then(r => ({ ok: r.status === 200 })),
                "default new tile": await tile(SITES.default, "same-cache", 12),
                "city-b new tile": await tile(SITES.b, "same-cache", 12),
                "create default layer": await create(SITES.default, "after-stop"),
                "create city-b layer": await create(SITES.b, "after-stop"),
            }
        } finally {
            await admin.query(`ALTER DATABASE ${pg.escapeIdentifier(SITES.a.database)} ALLOW_CONNECTIONS true`)
        }
        out["13 served after restoring city-a's DB"] = await tile(SITES.a, "same-cache", 13)

        await sleep(500)
        const plain = allOutput.replace(/\x1b\[[0-9;]*m/g, "")
        out["14 log"] = {
            "no interim [SECURITY] warning": !plain.includes("multi-tenant isolation is incomplete"),
            "job and periodic task failures": plain.split("\n").filter(l => /job failed|task failed|start failed/.test(l)).length,
        }
        out["15 no password printed"] = Object.values(SITES).filter(s => allOutput.includes(s.password)).map(s => s.app)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
    if (process.env.GOLDEN_TI_LOG) { console.log(allOutput) }
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await redis.flushdb().catch(() => undefined)
    redis.disconnect()
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
