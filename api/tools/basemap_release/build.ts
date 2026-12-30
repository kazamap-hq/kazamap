// Builds one blank basemap from the region pack in a throwaway environment and writes the two files that describe and hold it (BasemapPackage and PMTiles).
// Nothing of an existing kazamap is used: PostGIS and Redis run in containers of their own, and the api code and a tile-server run on this machine.
// release.ts turns the two files into the assets of a release.
//
//   cd api && npx tsx tools/basemap_release/build.ts <basemap id> --out <dir> [--files <dir>] [--threads <n>]
//
//   --out <dir>      Where <id>.json and <id>.pmtiles are written (created if missing; existing files of the same basemap are not overwritten).
//   --files <dir>    Source boundary files that are already on this machine (original names). A scenario whose files are all there is read from them, the others are downloaded.
//   --threads <n>    Tiles built at once (default 4).
//
// Needs docker. The region pack must be in the build (shared/plugins.gen.ts). A national basemap takes hours; keep the machine awake (macOS: caffeinate -i).

import { execFileSync, spawn, type ChildProcess } from "node:child_process"
import { randomBytes } from "node:crypto"
import { constants, createWriteStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { copyFile } from "node:fs/promises"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import * as yaml from "js-yaml"
import pg from "pg"

const API_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const POSTGIS_IMAGE = "imresamu/postgis:17-3.6-alpine"
const REDIS_IMAGE = "valkey/valkey:8-alpine"
const REPORT_MS = 60_000

const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, files: { type: "string" }, threads: { type: "string", default: "4" } },
})
const id = positionals[0]
if (!id || positionals.length > 1 || !options.out || !/^[1-9]\d?$/.test(options.threads)) {
    console.error("usage: npx tsx tools/basemap_release/build.ts <basemap id> --out <dir> [--files <dir>] [--threads <n>]")
    process.exit(2)
}
const outDir = path.resolve(options.out)
const outputs = { json: path.join(outDir, `${id}.json`), pmtiles: path.join(outDir, `${id}.pmtiles`) }
for (const f of Object.values(outputs)) {
    if (existsSync(f)) { throw new Error(`${f} already exists`) }
}
mkdirSync(outDir, { recursive: true })

const log = (message: string) => console.log(new Date().toISOString(), message)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const { port } = s.address() as { port: number }
        s.close(() => resolve(port))
    })
})
const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim()

const { GeneratedBasemapEntries, UseActiveRegions } = await import("kazamap-shared/plugin/registry")
const pack = GeneratedBasemapEntries().find(e => e.def.id === id)?.pack
if (!pack) { throw new Error(`no region pack in this build has the basemap "${id}"`) }
// The other packs in the build stay out: their source boundaries would be fetched too
UseActiveRegions(() => [pack.manifest.id])

// ------------------------------------------------------------------ Throwaway environment

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-basemap-build-"))
const configDirs = { api: path.join(tmp, "api"), tile: path.join(tmp, "tile") }
const pmtilesDir = path.join(tmp, "pmtiles")
const run = randomBytes(4).toString("hex")
const containers = { db: `kazamap-basemap-build-db-${run}`, redis: `kazamap-basemap-build-redis-${run}` }
const secret = () => randomBytes(24).toString("hex")
const passwords = { admin: secret(), tile: secret(), key: secret() }
const started: string[] = []
let tileServer: ChildProcess | null = null
const abort = new AbortController()

const removeAll = () => {
    tileServer?.kill("SIGKILL")
    // Detached, so that they are removed even if this process is killed while it waits
    if (started.length > 0) { spawn("docker", ["rm", "-f", "-v", ...started.splice(0)], { detached: true, stdio: "ignore" }).unref() }
    rmSync(tmp, { recursive: true, force: true })
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.once(signal, () => { removeAll(); process.exit(1) })
}

const startContainer = (name: string, args: string[]) => {
    // Listed first: a container that was created but did not start is removed too
    started.push(name)
    docker("run", "-d", "--name", name, ...args)
}

const startDatabase = async (port: number): Promise<pg.Client> => {
    startContainer(containers.db, [
        "-e", "POSTGRES_USER=kazamap", "-e", `POSTGRES_PASSWORD=${passwords.admin}`, "-e", "POSTGRES_DB=kazamap", "-p", `127.0.0.1:${port}:5432`, "--shm-size=1g",
        // The contents are thrown away, so durability is traded for speed
        POSTGIS_IMAGE, "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off", "-c", "shared_buffers=1GB", "-c", "max_wal_size=4GB",
    ])
    // The image restarts the server once after its init scripts; only the final one listens on TCP
    for (let i = 0; i < 120; i++) {
        const client = new pg.Client({ host: "127.0.0.1", port, user: "kazamap", password: passwords.admin, database: "kazamap" })
        try {
            await client.connect()
            // Without a listener a lost connection ends the process before the cleanup
            client.on("error", e => abort.abort(e))
            return client
        } catch {
            await client.end().catch(() => undefined)
            await sleep(1000)
        }
    }
    throw new Error("the database did not start")
}

const startTileServer = async (db: { port: number }, redisPort: number, admin: pg.Client): Promise<string> => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: "kazamap_tile_owner", schema: "kazamap_tile", user: "kazamap_tile_app", createUserPassword: passwords.tile })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`could not prepare the tile-server schema: ${prepared.reason}`) }
    writeFileSync(path.join(configDirs.tile, "db.yaml"), yaml.dump({
        host: "127.0.0.1", port: db.port, user: "kazamap_tile_app", password: passwords.tile, database: "kazamap",
        system_schema: "kazamap_tile", system_prefix: "", system_role: "kazamap_tile_owner",
    }), { mode: 0o600 })
    writeFileSync(path.join(configDirs.tile, "redis.yaml"), yaml.dump({ host: "127.0.0.1", port: redisPort, database: 0 }))
    const pgpass = path.join(tmp, "pgpass")
    writeFileSync(pgpass, `127.0.0.1:${db.port}:kazamap:kazamap:${passwords.admin}\n`, { mode: 0o600 })
    const port = await freePort()
    const env: NodeJS.ProcessEnv = {
        ...process.env, CONFIG_DIR: configDirs.tile, PGPASSFILE: pgpass, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1",
        LOCAL_CACHE_DIR: path.join(tmp, "cache"), PMTILES_DIR: pmtilesDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: passwords.key,
        BASEMAP_BUILD_THREADS: options.threads,
    }
    delete env.PGPASSWORD
    // execArgv has the TypeScript loader this script runs with
    const node = [process.execPath, ...process.execArgv]
    execFileSync(node[0], [...node.slice(1), "src/migrate.ts", "--su-user", "kazamap"], { cwd: TILE_DIR, env, stdio: ["ignore", "ignore", "inherit"] })
    // The tile-server reads the masters and the source boundaries from the api's schema
    await admin.query("GRANT USAGE ON SCHEMA kazamap TO kazamap_tile_app; GRANT SELECT ON ALL TABLES IN SCHEMA kazamap TO kazamap_tile_app")

    const logFile = path.join(outDir, `${id}.tile-server.log`)
    const output = createWriteStream(logFile)
    const child = tileServer = spawn(node[0], [...node.slice(1), "src/app.ts"], { cwd: TILE_DIR, env, stdio: ["ignore", "pipe", "pipe"] })
    child.stdout!.pipe(output)
    child.stderr!.pipe(output)
    child.once("exit", code => { if (!stopping) { abort.abort(new Error(`the tile-server stopped (${code}); see ${logFile}`)) } })
    const base = `http://127.0.0.1:${port}`
    for (let i = 0; i < 120; i++) {
        abort.signal.throwIfAborted()
        if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${passwords.key}` } }).then(r => r.ok, () => false)) { return base }
        await sleep(500)
    }
    throw new Error(`the tile-server did not start; see ${logFile}`)
}

/** Files of --files for the scenarios that can be read from them completely. */
const localFiles = async (dir: string): Promise<Record<string, string[]>> => {
    const { RegionMasterDetailFiles } = await import("../../src/manager/region_master_details")
    const names = new Set(readdirSync(dir))
    const out: Record<string, string[]> = {}
    for (const { scenario, files, whole } of await RegionMasterDetailFiles()) {
        const set = [files, whole].find(list => list?.length && list.every(f => names.has(f.name)))
        if (set) { out[scenario] = set.map(f => path.join(dir, f.name)) }
        log(`${scenario}: ${set ? `reading ${set.length} local file(s)` : "downloading"}`)
    }
    return out
}

let stopping = false
try {
    for (const dir of [...Object.values(configDirs), pmtilesDir]) { mkdirSync(dir) }
    const dbPort = await freePort()
    const redisPort = await freePort()
    log("starting the database and Redis")
    startContainer(containers.redis, ["-p", `127.0.0.1:${redisPort}:6379`, REDIS_IMAGE])
    const admin = await startDatabase(dbPort)
    // Written before the api modules are loaded: they read CONFIG_DIR
    writeFileSync(path.join(configDirs.api, "db.yaml"), yaml.dump({
        host: "127.0.0.1", port: dbPort, user: "kazamap", password: passwords.admin, database: "kazamap", system_schema: "kazamap", system_prefix: "",
    }), { mode: 0o600 })
    writeFileSync(path.join(configDirs.api, "app.yaml"), yaml.dump({ tile_server_endpoint: "/tiles", regions: [pack.manifest.id] }))
    Object.assign(process.env, {
        CONFIG_DIR: configDirs.api, INGEST_TEMP_DIR: path.join(tmp, "ingest"), TILE_SERVER_API_KEY: passwords.key,
        // Recorded as what built the basemap
        KAZAMAP_BUILD_ID: process.env.KAZAMAP_BUILD_ID || execFileSync("git", ["describe", "--always", "--dirty", "--abbrev=12"], { cwd: API_DIR, encoding: "utf8" }).trim(),
    })
    await admin.query("CREATE EXTENSION IF NOT EXISTS postgis; CREATE SCHEMA IF NOT EXISTS kazamap")
    const { Migrate } = await import("../../src/migrate")
    await Migrate({ client: admin })
    const { EnsureRegionMasters } = await import("../../src/manager/region_masters")
    log("loading the region masters")
    await EnsureRegionMasters()
    log("starting the tile-server")
    process.env.TILE_SERVER_INTERNAL_URL = await startTileServer({ port: dbPort }, redisPort, admin)

    // ------------------------------------------------------------------ Build

    const { ClaimGeneratedBasemapBuild, GeneratedBasemapPackage, GeneratedBasemapProgresses, ProcessGeneratedBasemapBuild } = await import("../../src/manager/generated_basemaps")
    const files = options.files ? await localFiles(path.resolve(options.files)) : undefined
    await ClaimGeneratedBasemapBuild(id)
    log(`building ${id}`)
    const report = setInterval(() => {
        void GeneratedBasemapProgresses([id]).then(([p]) => {
            const { tiles_done: done, tiles_total: total, eta_seconds: eta, scenario, step } = p.progress ?? {}
            log(total ? `tiles ${done} / ${total}${eta ? `, about ${Math.ceil(eta / 60)} min left` : ""}` : [p.stage, scenario, step].filter(Boolean).join(" "))
        }).catch(() => undefined)
    }, REPORT_MS)
    try {
        await ProcessGeneratedBasemapBuild(id, abort.signal, files)
    } finally {
        clearInterval(report)
    }
    const [{ status, error }] = await GeneratedBasemapProgresses([id])
    if (status !== "done") { throw new Error(`the build failed: ${error}`) }

    const { package: pkg } = await GeneratedBasemapPackage(id)
    const built = readdirSync(path.join(pmtilesDir, ".basemaps", id)).filter(f => f.endsWith(".pmtiles"))
    if (built.length !== 1) { throw new Error(`expected one PMTiles, found ${built.length}`) }
    await copyFile(path.join(pmtilesDir, ".basemaps", id, built[0]), outputs.pmtiles, constants.COPYFILE_EXCL)
    // Written last: a description is only there when its PMTiles is complete
    writeFileSync(outputs.json, `${JSON.stringify(pkg, null, 2)}\n`, { flag: "wx" })
    log(`${outputs.pmtiles}: ${pkg.tile_count} tiles, ${pkg.bytes} bytes`)
    await admin.end()
    const { Close } = await import("kazamap-shared/helpers/db")
    await Close()
} catch (e) {
    console.error((e as Error)?.message ?? e)
    process.exitCode = 1
} finally {
    stopping = true
    removeAll()
}
process.exit()
