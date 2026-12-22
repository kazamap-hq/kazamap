// Golden test for tile-server reload and restart.
// Starts the real tile-server (tile-server/src/app.ts) as a child process with Redis (GOLDEN_TILE_REDIS_URL; default redis://localhost:6381/13; same as tile_status.ts; FLUSHDB at the start and end)
// and runs reload and restart of the admin CLI (tile-server/src/cli.ts). The check interval is 1 second (TILE_SERVER_STATUS_INTERVAL_SEC).
//
// Fixtures (names start with golden_tr_; removed before and after)
// - default (db.yaml): schema golden_tr_tile in the golden DB.
// - DBs golden_tr_a, golden_tr_b, golden_tr_b2 and golden_tr_c (each with schema golden_tr_tile, a table of 5 points, and a slow view that sleeps per row).
// - The first servers.yaml has tenants city-a (a) and city-b (b). A reload adds city-c (c, auth: none), changes city-b's connection to b2, and removes city-c.
//
// What it checks
// - A YAML that fails the check (unknown key, a password that cannot connect, malformed) changes nothing (the CLI exits 1 and does not tell the tasks).
// - Tiles of an unchanged tenant (city-a) keep returning 200 during a reload.
// - An added tenant is served, and a tenant with a changed connection serves tiles from the new DB. Jobs marked with the old connection and jobs of a removed tenant remain, and fail when run.
// - For a tenant being removed or switched, the CLI waits for its running jobs (default); it does not wait past --timeout.
// - restart --force: puts running jobs back in the queue and exits. The restarted process does not run the previous schedule, releases the restart lock, and runs the requeued job to the end.
// - Changing only the key makes the old key return 401 and the new key work.
// - tenant add: appends the tenant and prints the key once (only the hash is written); a reload distributes it.
// - A schedule with --at (one per kind), --cancel, and the status and HTTP detail output.
//
//   cd api && npx tsx test/golden/tile_reload.ts

import { createHash } from "node:crypto"
import { ChildProcess, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { Queue } from "bullmq"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_reload.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_tr_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const KEY = "golden-tile-key-tr-admin"
const KEY_A = "golden-tile-key-tr-city-a"
const KEY_B = "golden-tile-key-tr-city-b"
const KEY_A2 = "golden-tile-key-tr-city-a-2"
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex")

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const DEFAULT_DB = decodeURIComponent(su.pathname.slice(1))

/** The DB and role of default and of each tenant (every schema is golden_tr_tile). */
const SITES = {
    default: { database: DEFAULT_DB, owner: `${P}owner`, app: `${P}app`, password: "golden-tr-pass-default-1" },
    a: { database: `${P}a`, owner: `${P}a_owner`, app: `${P}a_app`, password: "golden-tr-pass-a-2" },
    b: { database: `${P}b`, owner: `${P}b_owner`, app: `${P}b_app`, password: "golden-tr-pass-b-3" },
    b2: { database: `${P}b2`, owner: `${P}b2_owner`, app: `${P}b2_app`, password: "golden-tr-pass-b2-4" },
    c: { database: `${P}c`, owner: `${P}c_owner`, app: `${P}c_app`, password: "golden-tr-pass-c-5" },
} as const
type Site = typeof SITES[keyof typeof SITES]
const TENANT_SITES = [SITES.a, SITES.b, SITES.b2, SITES.c]
const dbOf = (s: Site, extra: Record<string, unknown> = {}) =>
    ({ ...conn, database: s.database, user: s.app, password: s.password, system_schema: SCHEMA, system_prefix: "", system_role: s.owner, ...extra })

const cityA = { db: dbOf(SITES.a), api_key_sha256: sha256(KEY_A) }
const cityB = { db: dbOf(SITES.b), api_key_sha256: sha256(KEY_B) }
const cityB2 = { db: dbOf(SITES.b2), api_key_sha256: sha256(KEY_B) }
const cityC = { db: dbOf(SITES.c), auth: "none" }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tr-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const writeServers = (v: unknown) => writeFileSync(path.join(configDir, "servers.yaml"), typeof v === "string" ? v : yaml.dump(v))

const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const plainOf = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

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
    for (const s of TENANT_SITES) {
        await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(s.database)} WITH (FORCE)`)
    }
    for (const schema of [SCHEMA, `${SCHEMA}_cache`]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const s of Object.values(SITES)) {
        for (const role of [s.app, s.owner]) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }
}

/** Creates the tile-server schema (migration CLI), a table of points and a slow view in the DB. */
const prepareSite = async (s: Site, label: string) => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await withSiteAdmin(s, async c => {
        await c.query("CREATE EXTENSION IF NOT EXISTS postgis")
        await c.query("BEGIN")
        const prepared = await PrepareOwnerRole(c, { role: s.owner, schema: SCHEMA, user: s.app, createUserPassword: s.password })
        await c.query(prepared.ok ? "COMMIT" : "ROLLBACK")
        if (!prepared.ok) { throw new Error(`PrepareOwnerRole ${label}: ${prepared.reason}`) }
    })
    const dir = path.join(tmp, `migrate-${label}`)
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
    if (r !== 0) { throw new Error(`tile migrate ${label} exited ${r}`) }
    if (s.database === DEFAULT_DB) { return }
    await withSiteAdmin(s, c => c.query(`
        CREATE SCHEMA ${DATA};
        CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
        INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
        CREATE VIEW ${DATA}.slow AS SELECT g AS id, ST_SetSRID(ST_MakePoint(139, 35), 4326)::geometry(Point, 4326) AS geom
            FROM generate_series(1, 150) g WHERE pg_catalog.pg_sleep(0.02) IS NOT NULL;
        GRANT USAGE ON SCHEMA ${DATA} TO ${s.app};
        GRANT SELECT ON ${DATA}.pts, ${DATA}.slow TO ${s.app};
    `))
}

// Puts the DB the query ran on into the tile as an attribute string (same as tile_tenants.ts).
const WHO_SQL = `SELECT id, 'tr[' || current_database() || ']' AS who, geom FROM ${DATA}.pts`
/** A rebuild takes about 3 seconds (150 rows x 0.02 seconds). */
const SLOW_SQL = `SELECT id, geom FROM ${DATA}.slow`
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

let allOutput = ""
const ENV_BASE = { CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }

/** Runs the admin CLI as a child process (stdin is not a TTY). */
const cli = (args: string[]) => new Promise<{ code: number | null, out: string, ms: number }>(resolve => {
    let out = ""
    const started = Date.now()
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: TILE_DIR, env: { ...process.env, ...ENV_BASE }, stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", c => { out += c })
    child.stderr.on("data", c => { out += c })
    child.on("exit", code => {
        allOutput += out
        resolve({ code, out: plainOf(out), ms: Date.now() - started })
    })
})
const jsonOf = (out: string) => JSON.parse(out.slice(out.indexOf("\n{") + 1))
/** The result line of each task in the CLI output (task names, schedule ids and times are masked). */
const resultLines = (out: string) => out.split("\n").filter(l => /^\s+(OK|NG) /.test(l))
    .map(l => l.trim().replace(/^(OK|NG) \S+ /, "$1 <task> ").replace(/ [0-9a-f]{8} /, " <id> ").replace(/ \d{4}-\d\d-\d\dT[\d:.]+Z/, " <at>"))

const run = async () => {
    await cleanup()
    await redis.flushdb()
    for (const s of TENANT_SITES) { await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(s.database)}`) }
    for (const [label, s] of Object.entries(SITES)) { await prepareSite(s, label) }
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(dbOf(SITES.default)))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))
    writeServers({ "city-a": cityA, "city-b": cityB })

    const port = await freePort()
    const base = `http://127.0.0.1:${port}`
    let child!: ChildProcess
    const startTile = async () => {
        // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_status.ts).
        child = spawn("tsx", ["src/app.ts"], {
            cwd: TILE_DIR,
            env: {
                ...process.env, ...ENV_BASE, LOCAL_CACHE_DIR: path.join(tmp, "cache"), PMTILES_DIR: path.join(tmp, "pmtiles"), TILE_PORT: String(port),
                TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "1", TILE_PREFETCH_ENABLED: "false",
            },
            stdio: ["ignore", "pipe", "pipe"],
        })
        child.stdout!.on("data", c => { allOutput += c })
        child.stderr!.on("data", c => { allOutput += c })
        for (let i = 0; i < 120; i++) {
            const r = await fetch(`${base}/healthz`).then(res => res.json() as Promise<any>, () => null)
            // The tasks the CLI waits for are those that put a result in Redis (after the first check).
            if (r?.status === "ok" && (await redis.keys("tile-status:task:*")).length > 0) { return }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(250)
        }
        throw new Error("tile-server did not become ok")
    }
    const stopTile = async () => {
        if (child.exitCode !== null) { return }
        const exited = new Promise(resolve => child.once("exit", resolve))
        child.kill("SIGTERM")
        await exited
    }

    const call = async (method: string, urlPath: string, body?: unknown, key: string | null = KEY) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
    }
    const create = (prefix: string, id: string, extra: Record<string, unknown> = {}) =>
        call("POST", `${prefix}/layers`, { layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra })
    const tile = async (prefix: string, id: string) => {
        const res = await fetch(`${base}${prefix}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
        if (!res.ok) { return { status: res.status } }
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
        return { status: res.status, who: [...new Set(body.toString("latin1").match(/tr\[[^\]]*\]/g) ?? [])] }
    }
    /** Rebuild state of the layer (status in GET /layers). */
    const layerStatus = async (prefix: string, id: string) => {
        const res = await fetch(`${base}${prefix}/layers?ids=${id}`, { headers: { Authorization: `Bearer ${KEY}` } })
        const json = await res.json().catch(() => null) as any
        return json?.rows?.[0]?.status ?? `(${res.status})`
    }
    const waitLayer = async (prefix: string, id: string, want: string, tries = 80) => {
        let s = ""
        for (let i = 0; i < tries; i++) {
            s = await layerStatus(prefix, id)
            if (s === want) { return s }
            await sleep(250)
        }
        return s
    }
    /** Waits until a running job appears in the rebuild queue. */
    const buildQueue = new Queue("layer-build", { connection: REDIS_CONN })
    const waitActiveBuild = async () => {
        for (let i = 0; i < 80; i++) {
            if ((await buildQueue.getJobCounts("active")).active > 0) { return true }
            await sleep(100)
        }
        return false
    }
    const secrets = Object.values(SITES).flatMap(s => [s.password]).concat([KEY, KEY_A, KEY_B, KEY_A2])

    const out: Record<string, unknown> = {}
    try {
        await startTile()
        out["01 initial"] = {
            "city-a layer": await create("/v1/city-a", "golden-tr-a"),
            "city-b layer": await create("/v1/city-b", "golden-tr-b"),
            "city-a tile": await tile("/v1/city-a", "golden-tr-a"),
            "city-b tile": await tile("/v1/city-b", "golden-tr-b"),
            "city-c(does not exist yet)": await call("GET", "/v1/city-c/layers?ids=x", undefined, null),
        }

        // A YAML that fails the check: nothing changes (the tasks are not told).
        const bad: Record<string, unknown> = {}
        for (const [label, servers] of [
            ["unknown key", { "city-a": cityA, "city-b": cityB, "city-c": { ...cityC, auht: "none" } }],
            ["password that cannot connect", { "city-a": cityA, "city-b": cityB, "city-c": { ...cityC, db: { ...cityC.db, password: "wrong" } } }],
            ["YAML syntax error", "city-a: [\n"],
        ] as [string, unknown][]) {
            writeServers(servers)
            const r = await cli(["reload"])
            bad[label] = { code: r.code, "changes nothing": r.out.includes("nothing changed"), "no request": await redis.exists("tile-control:request") === 0 }
        }
        bad["city-cstays absent"] = await call("GET", "/v1/city-c/layers?ids=x", undefined, null)
        bad["city-akeeps serving"] = await tile("/v1/city-a", "golden-tr-a")
        out["02 YAML that fails the check"] = bad

        // An unchanged servers.yaml: no change.
        writeServers({ "city-a": cityA, "city-b": cityB })
        const same = await cli(["reload"])
        out["03 no change"] = { code: same.code, results: resultLines(same.out) }

        // reload: adds city-c and changes city-b's connection to b2. city-a's tiles keep being fetched meanwhile.
        const seedQueue = new Queue("tile-seed", { connection: REDIS_CONN })
        /** Runs the delayed jobs right now and returns the failure reasons (a job left behind fails when it runs). */
        const runNow = async (id: string) => {
            await (await seedQueue.getJob(id))?.promote()
            for (let i = 0; i < 40; i++) {
                const state = await seedQueue.getJobState(id)
                if (!["waiting", "active", "prioritized"].includes(state)) {
                    // Reread after looking at the state (a job read earlier may not have a failure reason yet).
                    const job = await seedQueue.getJob(id)
                    return { state, reason: job?.failedReason ? JSON.parse(job.failedReason).reason : null }
                }
                await sleep(100)
            }
            return { state: "timeout" }
        }
        try {
            // Delayed jobs queued on the old connection (b): with a marker (left behind, fail when run) and without one (from a version before markers were added, so they are removed).
            await seedQueue.add("seed", { tenant_id: "city-b", tenant_target: "0000000000000000", seed_id: "0", layer_id: "x" }, { jobId: "city-b|golden-tr-old", delay: 600_000 })
            await seedQueue.add("seed", { tenant_id: "city-b", seed_id: "0", layer_id: "x" }, { jobId: "city-b|golden-tr-untagged", delay: 600_000 })
            let serving = true
            const statuses: number[] = []
            const loop = (async () => {
                while (serving) {
                    statuses.push((await tile("/v1/city-a", "golden-tr-a")).status)
                    await sleep(20)
                }
            })()
            writeServers({ "city-a": cityA, "city-b": cityB2, "city-c": cityC })
            const reloaded = await cli(["reload"])
            await sleep(300)
            serving = false
            await loop
            out["04 reload (add / change connection)"] = {
                code: reloaded.code,
                results: resultLines(reloaded.out),
                "city-a tile (during reload)": { count: statuses.length > 10, "non-200": statuses.filter(s => s !== 200) },
                "city-c(auth: none)": await call("GET", "/v1/city-c/layers?ids=x", undefined, null),
                "city-c layer and tile": { create: await create("/v1/city-c", "golden-tr-c"), tile: await tile("/v1/city-c", "golden-tr-c") },
                "city-b 's previous layer (absent in b2)": await tile("/v1/city-b", "golden-tr-b"),
                "city-b 's new layer (b2 DB)": { create: await create("/v1/city-b", "golden-tr-b"), tile: await tile("/v1/city-b", "golden-tr-b") },
                "job tagged with the previous destination remains": await seedQueue.getJobState("city-b|golden-tr-old"),
                "untagged job is removed": await seedQueue.getJob("city-b|golden-tr-untagged") === undefined,
                "request is gone": await redis.exists("tile-control:request:reload") === 0,
            }
            out["05 running the job tagged with the previous destination fails"] = await runNow("city-b|golden-tr-old")

            // Wait for the running jobs of a tenant being removed (default). Waiting jobs of the removed tenant remain.
            await call("POST", "/v1/city-c/layers", { layer_id: "golden-tr-c-slow", sql: SLOW_SQL, geom_column: "geom", cache_mode: "cache", mode: "async" })
            const active1 = await waitActiveBuild()
            await seedQueue.add("seed", { tenant_id: "city-c", seed_id: "0", layer_id: "x" }, { jobId: "city-c|golden-tr-left", delay: 600_000 })
            writeServers({ "city-a": cityA, "city-b": cityB2 })
            const removed = await cli(["reload"])
            out["06 remove (waits for running jobs)"] = {
                "rebuild was running": active1,
                code: removed.code,
                results: resultLines(removed.out),
                "waited (longer than 1 s)": removed.ms > 1000,
                "city-c": await call("GET", "/v1/city-c/layers?ids=x", undefined, null),
                "city-akeeps serving": await tile("/v1/city-a", "golden-tr-a"),
                "removed tenant's job remains": await seedQueue.getJobState("city-c|golden-tr-left"),
                "fails when run": await runNow("city-c|golden-tr-left"),
            }
        } finally {
            await seedQueue.close()
        }

        // Do not wait past --timeout (remove while the re-added city-c is in a slow rebuild).
        writeServers({ "city-a": cityA, "city-b": cityB2, "city-c": cityC })
        const readded = await cli(["reload"])
        await call("POST", "/v1/city-c/layers", { layer_id: "golden-tr-c-slow2", sql: SLOW_SQL, geom_column: "geom", cache_mode: "cache", mode: "async" })
        const active2 = await waitActiveBuild()
        writeServers({ "city-a": cityA, "city-b": cityB2 })
        const timedOut = await cli(["reload", "--timeout", "0"])
        out["07 does not wait past --timeout"] = {
            "re-added": { code: readded.code, results: resultLines(readded.out) },
            "rebuild was running": active2,
            code: timedOut.code,
            results: resultLines(timedOut.out),
            "city-c": await call("GET", "/v1/city-c/layers?ids=x", undefined, null),
        }
        // Wait for the rebuild that was running for the removed tenant to finish (so it is not mixed with the running job of the next step).
        for (let i = 0; i < 80 && (await buildQueue.getJobCounts("active")).active > 0; i++) { await sleep(100) }

        // Change only the key (the DB set is not touched).
        writeServers({ "city-a": { ...cityA, api_key_sha256: sha256(KEY_A2) }, "city-b": cityB2 })
        const rekeyed = await cli(["reload"])
        out["07b change only the key"] = {
            code: rekeyed.code,
            results: resultLines(rekeyed.out),
            "previous key": (await call("GET", "/v1/city-a/layers?ids=x", undefined, KEY_A)).status,
            "new key": (await call("GET", "/v1/city-a/layers?ids=x", undefined, KEY_A2)).status,
            "city-a tile": await tile("/v1/city-a", "golden-tr-a"),
        }

        // tenant add: append c's DB, which was removed, as city-d, and issue a key.
        const addArgs = ["tenant", "add", "city-d", "--host", conn.host, "--port", String(conn.port), "--database", SITES.c.database, "--user", SITES.c.app,
            "--password", SITES.c.password, "--system-schema", SCHEMA, "--system-role", SITES.c.owner]
        const addNoYes = await cli(addArgs)
        const added = await cli([...addArgs, "--yes"])
        const issuedKey = added.out.match(/api_key \([^)]*\): (\S+)/)?.[1] ?? ""
        const yamlAfterAdd = readFileSync(path.join(configDir, "servers.yaml"), "utf-8")
        const addTwice = await cli([...addArgs, "--yes"])
        const addSameDb = await cli(["tenant", "add", "city-e", "--host", conn.host, "--port", String(conn.port), "--database", SITES.b2.database, "--user", SITES.b2.app,
            "--password-env", "KZ_ENV_GOLDEN_TR_NOPE", "--system-schema", SCHEMA, "--yes"])
        const reloadAdded = await cli(["reload"])
        out["07c tenant add"] = {
            "without --yes (not a TTY)": { code: addNoYes.code, "hints --yes": addNoYes.out.includes("--yes") },
            "--yes": {
                code: added.code, audit: added.out.includes("[CLI_AUDIT]"), "key shown once": issuedKey.length > 30,
                "password not printed": !added.out.includes(SITES.c.password), "hash only, key not written": !yamlAfterAdd.includes(issuedKey) && yamlAfterAdd.includes(sha256(issuedKey)),
                "previous tenants' formatting kept (appended at the end)": yamlAfterAdd.startsWith(yaml.dump({ "city-a": { ...cityA, api_key_sha256: sha256(KEY_A2) }, "city-b": cityB2 })),
                ".bak": existsSync(path.join(configDir, "servers.yaml.bak")),
            },
            "same name": { code: addTwice.code, "already exists": addTwice.out.includes("already exists") },
            "same DB, env var missing": { code: addSameDb.code, lines: addSameDb.out.split("\n").filter(l => l.includes("[tenant add]")).map(l => l.slice(l.indexOf("[tenant add]"))) },
            "reload": { code: reloadAdded.code, results: resultLines(reloadAdded.out) },
            "city-dissued key": (await call("GET", "/v1/city-d/layers?ids=x", undefined, issuedKey)).status,
            "city-dwithout key": (await call("GET", "/v1/city-d/layers?ids=x", undefined, null)).status,
            "city-d tile (c's DB)": { create: await create("/v1/city-d", "golden-tr-d"), tile: await tile("/v1/city-d", "golden-tr-d") },
        }

        // A schedule with --at (one per kind) and its cancellation.
        const at = new Date(Date.now() + 3600_000).toISOString()
        const scheduledReload = await cli(["reload", "--at", at])
        const scheduledRestart = await cli(["restart", "--at", at])
        // Wait until two schedules appear in the task result (put in Redis every second).
        for (let i = 0; i < 40; i++) {
            const keys = await redis.keys("tile-status:task:*")
            const reports = await Promise.all(keys.map(async k => JSON.parse(await redis.get(k) ?? "{}")))
            if (reports.some(r => r.control?.scheduled?.length === 2)) { break }
            await sleep(250)
        }
        const statusScheduled = await cli(["status"])
        const httpDetail = await fetch(`${base}/status`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.json() as Promise<any>)
        const tenantDetail = await fetch(`${base}/v1/city-a/status`, { headers: { Authorization: `Bearer ${KEY_A2}` } }).then(r => r.json() as Promise<any>)
        const twice = await cli(["reload", "--at", at])
        const cancelled = await cli(["reload", "--cancel"])
        const cancelledRestart = await cli(["restart", "--cancel"])
        const cancelNone = await cli(["reload", "--cancel"])
        await sleep(1500)
        const statusAfterCancel = await cli(["status"])
        out["08 --at scheduling and --cancel"] = {
            "schedule": { reload: scheduledReload.code, restart: scheduledRestart.code },
            "shown in status (reload first)": statusScheduled.out.split("\n").filter(l => l.startsWith("scheduled ")).map(l => l.split(" ")[1]),
            "task waits for the schedule": statusScheduled.out.includes("now scheduled"),
            "control in HTTP detail": { keys: Object.keys(httpDetail.control ?? {}).sort(), state: httpDetail.control?.state, scheduled: httpDetail.control?.scheduled?.map((q: any) => q.kind) },
            "not exposed on the tenant endpoint": !("control" in tenantDetail),
            "same kind cannot be queued twice": { code: twice.code, "scheduled request exists": twice.out.includes("a scheduled request exists") },
            "--cancel": { reload: cancelled.code, restart: cancelledRestart.code, audit: cancelled.out.includes("[CLI_AUDIT]") },
            "--cancel with nothing scheduled": cancelNone.code,
            "removed from status": !statusAfterCancel.out.split("\n").some(l => l.startsWith("scheduled ")),
            "task's last result": statusAfterCancel.out.split("\n").find(l => l.includes("reload/restart:"))?.trim().replace(/ [0-9a-f]{8} /, " <id> ").replace(/ \d{4}-\d\d-\d\dT[\d:.]+Z/, " <at>"),
            "usage errors": {
                "--at in the past": (await cli(["reload", "--at", "2000-01-01T00:00:00Z"])).code,
                "negative --timeout": (await cli(["reload", "--timeout", "-1"])).code,
                "--cancel with --force": (await cli(["reload", "--cancel", "--force"])).code,
            },
        }

        // restart --force: puts the running rebuild back in the queue and exits. The restarted process releases the lock and runs the requeued job to the end.
        await call("POST", "/v1/city-a/layers", { layer_id: "golden-tr-a-slow", sql: SLOW_SQL, geom_column: "geom", cache_mode: "cache", mode: "async" })
        const active3 = await waitActiveBuild()
        const exited = new Promise<number | null>(resolve => child!.once("exit", resolve))
        const restarted = await cli(["restart", "--force"])
        const exitCode = await Promise.race([exited, sleep(20_000).then(() => "timeout")])
        const lock = await redis.get("tile-control:restart-lock")
        const waitingAfterExit = (await buildQueue.getJobCounts("wait")).wait
        const result = JSON.parse(await redis.get((await redis.keys("tile-control:result:*"))[0]) ?? "{}")
        await startTile()
        let lockAfter = 1
        for (let i = 0; i < 40 && lockAfter; i++) {
            lockAfter = await redis.exists("tile-control:restart-lock")
            await sleep(250)
        }
        out["09 restart --force"] = {
            "rebuild was running": active3,
            code: restarted.code,
            "task running the CLI (same hostname) is told it restarts last": restarted.out.includes("restarts next"),
            "tile-server exited (exit code)": exitCode,
            "restart lock": lock ? Object.keys(JSON.parse(lock)).sort() : null,
            "result": { result: result.result, released_jobs: result.released_jobs, timed_out: result.timed_out ?? null },
            "returned to the queue": waitingAfterExit >= 1,
            "after restart": {
                "lock released": lockAfter === 0,
                "previous request is not run (result stays restarting)": JSON.parse(await redis.get((await redis.keys("tile-control:result:*"))[0]) ?? "{}").result,
                "returned jobs run to completion": await waitLayer("/v1/city-a", "golden-tr-a-slow", "active"),
                "city-a tile": await tile("/v1/city-a", "golden-tr-a"),
                "city-b tile (b2)": await tile("/v1/city-b", "golden-tr-b"),
            },
        }

        const plain = plainOf(allOutput)
        // The connections of the status check (every second here) are counted too when it runs at the moment of the stop
        out["10 [CONTROL] log"] = plain.split("\n").filter(l => l.includes("[CONTROL]")).map(l => l.slice(l.indexOf("[CONTROL]"))
            .replace(/cancelled [1-9]\d* running/, "cancelled 1 or more running")
            .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>").replace(/lock of \S+ \(/, "lock of <task> (").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/, "<at>"))
        out["11 no password or key printed"] = secrets.filter(v => allOutput.includes(v))
        await buildQueue.close()
    } finally {
        await stopTile()
    }
    if (process.env.GOLDEN_TR_LOG) { console.log(allOutput) }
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
