// The screenshot stack: an empty database made anew on every run, and the api, the tile-server and
// webui's vite started on the host on their own ports. It doesn't use dev's database, config or processes; it borrows dev's
// PostgreSQL cluster and Redis (another database number), like the golden tests.
//
//   DB      kazamap_shots on SHOTS_SUPERUSER_URL (default: the golden tests' superuser, GOLDEN_SUPERUSER_URL in api/.env)
//   Redis   db 10 of dev's redis-app (6380) and redis-tile (6381). It must be empty or ours (the marker key); it is flushed on start
//   api     127.0.0.1:3141   tile-server 127.0.0.1:3142   webui (vite) 127.0.0.1:5191
//   files   127.0.0.1:3143 (seed.mts serves the zip of the whole-zip schedule there; the api may fetch from 127.0.0.1)
//
// The config, logs and caches are in docs-site/.shots/ (gitignored). The processes use the host's node_modules of api,
// tile-server and webui (the same ones the golden tests use).
import { spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

export const SITE_DIR = join(dirname(fileURLToPath(import.meta.url)), "../..")
export const ROOT = join(SITE_DIR, "..")
export const WORK_DIR = join(SITE_DIR, ".shots")

/** SHOTS_SUPERUSER_URL, or the golden tests' superuser (GOLDEN_SUPERUSER_URL in api/.env) on the database kazamap_shots */
const superuserUrl = (): string => {
    if (process.env.SHOTS_SUPERUSER_URL) { return process.env.SHOTS_SUPERUSER_URL }
    let golden = process.env.GOLDEN_SUPERUSER_URL
    if (!golden) {
        try {
            golden = readFileSync(join(ROOT, "api/.env"), "utf8").match(/^\s*GOLDEN_SUPERUSER_URL\s*=\s*["']?([^"'\n]+)/m)?.[1]
        } catch { /* no api/.env */ }
    }
    if (!golden) { throw new Error("set SHOTS_SUPERUSER_URL (or GOLDEN_SUPERUSER_URL in api/.env): a superuser of a PostgreSQL with PostGIS") }
    const url = new URL(golden.trim())
    url.pathname = "/kazamap_shots"
    return url.toString()
}
export const SUPERUSER_URL = superuserUrl()
const REDIS_APP = { host: "127.0.0.1", port: 6380, db: 10 }
const REDIS_TILE = { host: "127.0.0.1", port: 6381, db: 10 }
export const PORTS = { api: 3141, tile: 3142, webui: 5191, files: 3143 }
export const WEBUI_ORIGIN = `http://127.0.0.1:${PORTS.webui}`
export const API_URL = `http://127.0.0.1:${PORTS.api}`
const SYSTEM_SCHEMA = "kazamap"
const TILE_SCHEMA = "kazamap_tile"
const TILE_CACHE_SCHEMA = "kazamap_tile_cache"
/** Set in both Redis databases on start: a database that has keys but not this one is someone else's, and isn't flushed */
const REDIS_MARKER = "kazamap-docs-shots"

// pg and ioredis from api's node_modules (docs-site doesn't depend on them)
const requireApi = createRequire(join(ROOT, "api/package.json"))
// Only what this file uses (their types are in api's node_modules, out of docs-site's reach)
type PgClient = { connect(): Promise<void>, end(): Promise<void>, query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }
const pg = requireApi("pg") as { Client: new (o: { connectionString: string }) => PgClient, escapeIdentifier(s: string): string }
type RedisClient = { connect(): Promise<void>, disconnect(): void, dbsize(): Promise<number>, exists(k: string): Promise<number>, flushdb(): Promise<unknown>, set(k: string, v: string): Promise<unknown> }
const Redis = requireApi("ioredis") as new (o: { host: string, port: number, db: number, lazyConnect: boolean, maxRetriesPerRequest: number }) => RedisClient

const yaml = (o: Record<string, unknown>) =>
    Object.entries(o).map(([k, v]) => `${k}: ${Array.isArray(v) ? `\n${v.map(x => `  - ${JSON.stringify(x)}`).join("\n")}` : JSON.stringify(v)}`).join("\n") + "\n"

const database = decodeURIComponent(new URL(SUPERUSER_URL).pathname.slice(1))

/** Drops and creates the database, with postgis and the schemas setup makes (migrate doesn't create them) */
const resetDatabase = async () => {
    if (!/^kazamap_shots/.test(database)) { throw new Error(`SHOTS_SUPERUSER_URL: the database must be named kazamap_shots… (got ${database}); it is dropped on every run`) }
    const maintenance = new URL(SUPERUSER_URL)
    maintenance.pathname = "/postgres"
    const admin = new pg.Client({ connectionString: maintenance.toString() })
    await admin.connect()
    try {
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(database)} WITH (FORCE)`)
        await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(database)}`)
    } finally { await admin.end() }
    const client = new pg.Client({ connectionString: SUPERUSER_URL })
    await client.connect()
    try {
        await client.query(`CREATE EXTENSION IF NOT EXISTS postgis; CREATE SCHEMA ${SYSTEM_SCHEMA}`)
    } finally { await client.end() }
}

const resetRedis = async () => {
    for (const r of [REDIS_APP, REDIS_TILE]) {
        const redis = new Redis({ host: r.host, port: r.port, db: r.db, lazyConnect: true, maxRetriesPerRequest: 1 })
        await redis.connect()
        try {
            const size = await redis.dbsize()
            if (size > 0 && !(await redis.exists(REDIS_MARKER))) {
                throw new Error(`Redis ${r.host}:${r.port} db ${r.db} has ${size} keys that aren't the screenshot stack's; not flushing it`)
            }
            await redis.flushdb()
            await redis.set(REDIS_MARKER, "1")
        } finally { redis.disconnect() }
    }
}

/** CONFIG_DIR of the api and the tile-server (the same files setup writes; secrets in plain text, it's a throwaway database) */
/** The regions enabled in the stack (app.yaml) */
const SHOT_REGIONS = ["jp", "us"]

const writeConfig = () => {
    const su = new URL(SUPERUSER_URL)
    const db = {
        host: su.hostname, port: Number(su.port || 5432),
        user: decodeURIComponent(su.username), password: decodeURIComponent(su.password),
        database, system_prefix: "", encrypt_secrets: false,
    }
    const apiDir = join(WORK_DIR, "config/api")
    const tileDir = join(WORK_DIR, "config/tile")
    for (const d of [apiDir, tileDir]) { mkdirSync(d, { recursive: true }) }
    writeFileSync(join(apiDir, "db.yaml"), yaml({ ...db, system_schema: SYSTEM_SCHEMA }))
    writeFileSync(join(apiDir, "redis.yaml"), yaml(REDIS_APP))
    writeFileSync(join(apiDir, "auth.yaml"), yaml({ type: "password" }))
    writeFileSync(join(apiDir, "tile_schemas.yaml"), yaml({ system: TILE_SCHEMA, cache: TILE_CACHE_SCHEMA }))
    // regions: the region packs the guides use (getting-started's Japanese example imports Japan's public data; without regions the api
    // enables none, and the import is refused with plugin_required)
    // import.url: the whole-zip schedule fetches its zip from seed.mts's server on 127.0.0.1 (private addresses are refused by default)
    // ai: an organization key so that the chat shows a destination (ai-chat). Gemini, as its organization key only chats (the import
    // screens show no AI assist, and the other shots stay the same). The key is a dummy: the shots open the chat and send nothing
    writeFileSync(join(apiDir, "app.yaml"), yaml({
        cors: false, tile_server_endpoint: "/tiles", regions: SHOT_REGIONS,
        import: { url: { allow_private_cidrs: [`127.0.0.1/32`] } },
        ai: { provider: "gemini", model: "gemini-3.8-flash", api_key: "shots-dummy-key" },
    }))
    writeFileSync(join(tileDir, "db.yaml"), yaml({ ...db, system_schema: TILE_SCHEMA }))
    writeFileSync(join(tileDir, "redis.yaml"), yaml(REDIS_TILE))
    return { apiDir, tileDir }
}

/** vite: webui's own config, with the proxies pointed at this stack and a cache of its own (the same cacheDir would rebuild dev's deps) */
const writeViteConfig = () => {
    // Inside webui's node_modules so that the config's imports (vite, the plugins) resolve from webui
    const dir = join(ROOT, "webui/node_modules/.kazamap-docs-shots")
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "vite.config.mjs")
    writeFileSync(file, `// Written by docs-site/scripts/shots/stack.mts
import base from ${JSON.stringify(join(ROOT, "webui/vite.config.ts"))}
const targets = { "http://api:3000": ${JSON.stringify(API_URL)}, "http://tile:3030": "http://127.0.0.1:${PORTS.tile}" }
export default async env => {
    const c = typeof base === "function" ? await base(env) : base
    const proxy = Object.fromEntries(Object.entries(c.server.proxy).map(([k, v]) => [k, { ...v, target: targets[v.target] ?? v.target }]))
    return {
        ...c,
        root: ${JSON.stringify(join(ROOT, "webui"))},
        cacheDir: ${JSON.stringify(join(WORK_DIR, "vite-cache"))},
        clearScreen: false,
        server: { ...c.server, host: "127.0.0.1", port: ${PORTS.webui}, strictPort: true, proxy, watch: null, hmr: false },
    }
}
`)
    return file
}

const TSX = process.env.SHOTS_TSX ?? "tsx"

const children: ChildProcess[] = []

const start = (name: string, cwd: string, command: string, args: string[], env: Record<string, string>) => {
    const log = createWriteStream(join(WORK_DIR, `logs/${name}.log`))
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    child.on("error", e => { console.error(`[shots] ${name}: ${e.message}`) })
    child.stdout!.pipe(log)
    child.stderr!.pipe(log)
    child.on("exit", code => { if (!stopping && code !== 0) { console.error(`[shots] ${name} exited (${code}); see .shots/logs/${name}.log`) } })
    children.push(child)
    return child
}

const run = (name: string, cwd: string, command: string, args: string[], env: Record<string, string>) => new Promise<void>((resolve, reject) => {
    const child = start(name, cwd, command, args, env)
    child.on("exit", code => code === 0 ? resolve() : reject(new Error(`${name} failed (${code}); see .shots/logs/${name}.log`)))
})

const waitFor = async (name: string, url: string, timeoutMs = 120_000) => {
    const until = Date.now() + timeoutMs
    while (Date.now() < until) {
        try { if ((await fetch(url)).ok) { return } } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 500))
    }
    throw new Error(`${name} didn't come up at ${url}; see .shots/logs/${name}.log`)
}

let stopping = false

export const StopStack = () => {
    stopping = true
    for (const c of children) { if (c.exitCode === null) { c.kill("SIGTERM") } }
}

/** Makes the database and starts the three processes. Returns when the webui answers */
export const StartStack = async () => {
    rmSync(WORK_DIR, { recursive: true, force: true })
    for (const d of ["logs", "ingest", "import-reports", "raster", "tile-cache", "pmtiles"]) { mkdirSync(join(WORK_DIR, d), { recursive: true }) }
    process.once("exit", StopStack)
    for (const signal of ["SIGINT", "SIGTERM"] as const) { process.once(signal, () => { StopStack(); process.exit(130) }) }

    console.info(`[shots] database ${database}`)
    await resetDatabase()
    await resetRedis()
    const { apiDir, tileDir } = writeConfig()
    const tileKey = randomBytes(24).toString("hex")
    const signKey = randomBytes(32).toString("hex")
    // tsx on PATH (api and tile-server don't depend on it; the golden tests run it with npx the same way)
    const tsx = (_dir: string) => TSX
    const tileEnv = {
        CONFIG_DIR: tileDir, TILE_PORT: String(PORTS.tile), TILE_SERVER_SYSTEM_SCHEMA: TILE_SCHEMA,
        REDIS_URL: `redis://${REDIS_TILE.host}:${REDIS_TILE.port}/${REDIS_TILE.db}`,
        TILE_SERVER_API_KEY: tileKey, TILE_SIGN_KEY: signKey, TIMEZONE: "UTC", NODE_ENV: "development",
        LOCAL_CACHE_DIR: join(WORK_DIR, "tile-cache"), PMTILES_DIR: join(WORK_DIR, "pmtiles"), RASTER_DIR: join(WORK_DIR, "raster"),
    }
    const apiEnv = {
        CONFIG_DIR: apiDir, API_PORT: String(PORTS.api), API_BASE_URL: `${WEBUI_ORIGIN}/api`, NODE_ENV: "development", TIMEZONE: "UTC",
        TILE_SERVER_INTERNAL_URL: `http://127.0.0.1:${PORTS.tile}`, TILE_SERVER_API_KEY: tileKey, TILE_SIGN_KEY: signKey,
        TILE_SERVER_REDIS_URL: `redis://${REDIS_TILE.host}:${REDIS_TILE.port}/${REDIS_TILE.db}`, TILE_SERVER_SYSTEM_SCHEMA: TILE_SCHEMA,
        INGEST_TEMP_DIR: join(WORK_DIR, "ingest"), IMPORT_REPORT_DIR: join(WORK_DIR, "import-reports"), RASTER_DIR: join(WORK_DIR, "raster"),
    }

    console.info("[shots] migrate")
    await run("migrate-api", join(ROOT, "api"), tsx("api"), ["src/migrate.ts"], apiEnv)
    await run("migrate-tile", join(ROOT, "tile-server"), tsx("tile-server"), ["src/migrate.ts"], tileEnv)

    console.info(`[shots] api :${PORTS.api}, tile-server :${PORTS.tile}, webui :${PORTS.webui}`)
    start("tile", join(ROOT, "tile-server"), tsx("tile-server"), ["src/app.ts"], tileEnv)
    start("api", join(ROOT, "api"), tsx("api"), ["src/app.ts"], apiEnv)
    start("webui", join(ROOT, "webui"), join(ROOT, "webui/node_modules/.bin/vite"), ["--config", writeViteConfig()], {})
    await waitFor("tile", `http://127.0.0.1:${PORTS.tile}/healthz`)
    await waitFor("api", `${API_URL}/healthz`)
    await waitFor("webui", `${WEBUI_ORIGIN}/`)
    return { apiEnv }
}

/** Runs SQL on the stack's database as the superuser */
export const Sql = async (text: string, values: unknown[] = []) => {
    const client = new pg.Client({ connectionString: SUPERUSER_URL })
    await client.connect()
    try { return (await client.query(text, values)).rows } finally { await client.end() }
}

/** Runs a snippet with the api's code (its path aliases and config), e.g. to make a session. Prints what the snippet prints */
export const ApiSnippet = (code: string, env: Record<string, string>) => new Promise<string>((resolve, reject) => {
    const child = spawn(TSX, ["-e", code], { cwd: join(ROOT, "api"), env: { ...process.env, ...env } })
    let out = "", err = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { err += d })
    child.on("exit", c => c === 0 ? resolve(out) : reject(new Error(`api snippet failed (${c}): ${err}`)))
})
