// Golden test for how tile-server records its own errors.
//
// - Recording (RecordTileServerError in tile-server/src/manager/error_report.ts): called in a child process (tile_error_reports_driver.ts) with the tile-server config.
// kazamap bugs (TypeError, XX000) are recorded. User SQL errors (23505, 42P01), deliberately thrown errors ({ position, reason }), DB switches and
// BullMQ DelayedError are not recorded. The same bug is one row (the count goes up). Only content that went through the redaction remains. Outside a tenant context, rows go to the default (db.yaml) table.
// Nothing is recorded without db.yaml. A 500 from an admin endpoint is recorded for every error except user SQL errors (deliberately thrown ones too).
// - GET /errors: on a real tile-server (child process). Needs a key; a malformed since returns 400; limit and next page through the rows; it returns 404 in serve-only mode.
// - The API's collection (PullTileServerErrors in api/src/manager/error_report.ts): rows enter the local records with source: tile-server. Receiving the same row again keeps the count,
// a higher count updates it, it behaves the same if the cursor (Redis) is lost, and it does not throw when tile-server is unreachable.
// - Rows are deleted by tile-server's retention (default 90 days; changed by the env TILE_SERVER_ERROR_RETENTION_DAYS).
// - uid, fingerprint and time are not output. A frame is only fn@file.
//
//   cd api && npx tsx test/golden/tile_error_reports.ts
//
// Uses the golden DB (GOLDEN_SUPERUSER_URL; needs error_reports: npm run golden:bootstrap) and Redis (GOLDEN_REDIS_URL).
// The tile-server schema (golden_ter_tile) and roles are removed at the start and end.

import "ansuko/plugins/prototype"
import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, resetSql, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_error_reports.golden.json")
const DRIVER = path.join(HERE, "tile_error_reports_driver.ts")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const P = "golden_ter_"
const OWNER = `${P}owner`
const APP = `${P}app`
const SCHEMA = `${P}tile`
const KEY = "golden-tile-key-ter"
const PASSWORD = "golden-ter-pass-app-1"
/** Values that must not remain after redaction (the driver's "secret in the message"). */
const SECRETS = ["hunter2-golden", "db.internal.example", "山田太郎", "/srv/data/secret.csv", "secret.csv"]

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

delete process.env.KAZAMAP_BUILD_ID
setupConfig({})
const apiConfigDir = process.env.CONFIG_DIR!
writeFileSync(path.join(apiConfigDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_ter:"

const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { PullTileServerErrors } = await import("@src/manager/error_report")

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ter-"))
const tileConfigDir = path.join(tmp, "config")
const emptyConfigDir = path.join(tmp, "empty")
mkdirSync(tileConfigDir)
mkdirSync(emptyConfigDir)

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
    for (const schema of [SCHEMA, `${SCHEMA}_cache`]) { await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`) }
    for (const role of [APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

const childEnv = (configDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, DATABASE_URL: "", REDIS_URL: "", REDIS_PREFIX: "", FORCE_COLOR: "0", NO_COLOR: "1", ...extra }
    delete env.KAZAMAP_BUILD_ID
    return env
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_auth_role_mode.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORD })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env = childEnv(tileConfigDir, { PGPASSFILE: pgpass })
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

/** Runs the driver with the tile-server config and returns the JSON result. */
const driver = (op: string, configDir = tileConfigDir, extraEnv: Record<string, string> = {}) => new Promise<Record<string, unknown>>((resolve, reject) => {
    let output = ""
    const child = spawn("tsx", [DRIVER, op], { cwd: TILE_DIR, env: childEnv(configDir, extraEnv), stdio: ["ignore", "pipe", "pipe"] })
    child.stdout.on("data", c => { output += c })
    child.stderr.on("data", c => { output += c })
    child.on("exit", () => {
        const line = output.split("\n").find(l => l.startsWith("@@"))
        line ? resolve(JSON.parse(line.slice(2))) : reject(new Error(`driver ${op}: ${output}`))
    })
})

let allOutput = ""
/** Starts tile-server, runs fn, then stops it. */
const withTileServer = async <T>(env: Record<string, string>, fn: (base: string) => Promise<T>): Promise<T> => {
    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_render_user.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: childEnv(tileConfigDir, { LOCAL_CACHE_DIR: path.join(tmp, `cache${port}`), TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "", ...env }),
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`
    try {
        for (let i = 0; ; i++) {
            if ((await fetch(`${base}/versions`).catch(() => null))?.ok) { break }
            if (child.exitCode !== null || i > 120) { throw new Error(`tile-server did not start: ${allOutput}`) }
            await sleep(250)
        }
        return await fn(base)
    } finally {
        child.kill("SIGTERM")
        await new Promise(resolve => child.exitCode !== null ? resolve(null) : child.on("exit", resolve))
    }
}

const frames = (fs: any[] | undefined) => fs?.map(f => `${f.fn ?? "?"}@${f.file}`)
const payloadOf = (p: any) => p && { ...p, stack: frames(p.stack) }
const leaked = (v: unknown) => SECRETS.filter(s => JSON.stringify(v).includes(s))

/** The tile-server table (time and uid are not output; in the order they first occurred). */
const tileRows = async () => (await admin.query(
    `SELECT version, count::int AS count, payload FROM ${pg.escapeIdentifier(SCHEMA)}.error_reports ORDER BY first_at, uid`,
)).rows.map(r => ({ ...r, payload: payloadOf(r.payload) }))
/** The API's local records that came from tile-server. */
const apiRows = async () => (await admin.query(
    `SELECT source, version, count::int AS count, last_user_uid, payload FROM ${SYSTEM_SCHEMA}.error_reports WHERE source = 'tile-server' ORDER BY first_at, uid`,
)).rows.map(r => ({ ...r, payload: payloadOf(r.payload) }))
/** Whether fingerprint, count and first/last time match between the API and tile-server (n is the number of rows linked by fingerprint and version). */
const timesMatch = async () => (await admin.query(
    `SELECT pg_catalog.bool_and(a.count = t.count AND a.first_at = t.first_at AND a.last_at = t.last_at) AS ok, pg_catalog.count(*)::int AS n
     FROM ${SYSTEM_SCHEMA}.error_reports a JOIN ${pg.escapeIdentifier(SCHEMA)}.error_reports t ON t.fingerprint = a.fingerprint AND t.version = a.version
     WHERE a.source = 'tile-server'`,
)).rows[0]

const result: Record<string, unknown> = {}
try {
    await cleanup()
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.error_reports`)
    await Redis.Clear()
    writeFileSync(path.join(tileConfigDir, "db.yaml"), yaml.dump({ ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }))
    await createTileSchema()

    // ---- Recording
    result["01 what is recorded and what is not"] = await driver("record")
    result["01b once more (same row)"] = await driver("again")
    result["01c no db.yaml (not recorded)"] = await driver("again", emptyConfigDir)
    result["01d 500 from an admin endpoint (whether it is recorded)"] = await driver("response")
    const recorded = await tileRows()
    result["02 tile-server table"] = recorded
    result["03 original values do not remain"] = leaked(recorded)

    // ---- GET /errors
    await withTileServer({}, async base => {
        const get = async (urlPath: string, key: string | null = KEY) => {
            const res = await fetch(`${base}${urlPath}`, { headers: key ? { Authorization: `Bearer ${key}` } : {} })
            return { status: res.status, json: await res.json().catch(() => null) as any }
        }
        const all = await get("/errors")
        const first = await get("/errors?limit=1")
        const second = await get(`/errors?limit=1&since=${encodeURIComponent(first.json?.next)}`)
        const rest = await get(`/errors?since=${encodeURIComponent(second.json?.next)}`)
        const end = await get(`/errors?since=${encodeURIComponent(all.json?.next)}`)
        result["04 GET /errors permissions and malformed requests"] = {
            "no key": (await get("/errors", null)).status,
            "wrong key": (await get("/errors", "wrong-key")).status,
            "with key": all.status,
            "sub path": (await get("/errors/x")).status,
            "malformed since": { status: (await get("/errors?since=yesterday")).status, reason: (await get("/errors?since=1;DROP")).json?.reason },
            "limit is not a number (default)": (await get("/errors?limit=abc")).json?.rows?.length,
        }
        result["05 GET /errors contents"] = {
            "row fields": Object.keys(all.json?.rows?.[0] ?? {}).sort(),
            "rows (oldest first)": (all.json?.rows ?? []).map((r: any) => ({ kind: r.payload.kind, code: r.payload.code ?? null, count: r.count })),
            "next is last_at of the last row": all.json?.next === all.json?.rows?.at(-1)?.last_at,
            "first row of limit=1 is the first row overall": first.json?.rows?.length === 1 && first.json.rows[0].last_at === all.json.rows[0].last_at,
            "first row of since=next is the second row overall": second.json?.rows?.length === 1 && second.json.rows[0].last_at === all.json.rows[1].last_at,
            "rest after that": rest.json?.rows?.length,
            "from the last next (0 rows, next unchanged)": { rows: end.json?.rows?.length, same_next: end.json?.next === all.json?.next },
        }

        // ---- The API's collection
        process.env.TILE_SERVER_INTERNAL_URL = base
        process.env.TILE_SERVER_API_KEY = KEY
        const taken1 = await PullTileServerErrors()
        const pulled = await apiRows()
        const taken2 = await PullTileServerErrors()
        const again = await driver("again")
        const taken3 = await PullTileServerErrors()
        const afterAgain = await apiRows()
        await Redis.Clear()
        const taken4 = await PullTileServerErrors()
        result["06 collection by the api"] = {
            "taken count": taken1,
            "api rows": pulled,
            "original values do not remain": leaked(pulled),
            "counts and times match tile-server": await timesMatch(),
            "continue (nothing new)": taken2,
            "count advanced in tile-server": again,
            "continue (1 advanced row)": taken3,
            "counts match": afterAgain.map(r => ({ kind: r.payload.kind, count: r.count })),
            "cursor lost (take everything again)": taken4,
            "same after taking again": JSON.stringify(await apiRows()) === JSON.stringify(afterAgain),
            "counts and times still match after taking again": await timesMatch(),
        }
    })

    // Unreachable tile-server, or no config.
    process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${await freePort()}`
    const unreachable = await PullTileServerErrors()
    delete process.env.TILE_SERVER_INTERNAL_URL
    result["07 unreachable or not configured (does not throw)"] = { "unreachable": unreachable, "not configured": await PullTileServerErrors() }

    // No endpoint in serve-only mode.
    result["08 serve-only mode"] = await withTileServer({ TILE_SERVER_MODE: "serve" }, async base =>
        (await fetch(`${base}/errors`, { headers: { Authorization: `Bearer ${KEY}` } })).status)

    // ---- tile-server retention (default 90 days; changed by env)
    await admin.query(`UPDATE ${pg.escapeIdentifier(SCHEMA)}.error_reports SET last_at = pg_catalog.now() - interval '91 days' WHERE payload->>'message' = 'internal error in tile build'`)
    await admin.query(`UPDATE ${pg.escapeIdentifier(SCHEMA)}.error_reports SET last_at = pg_catalog.now() - interval '89 days' WHERE payload->>'kind' = 'TypeError'`)
    result["09 tile-server retention"] = { ...await driver("cleanup"), "remaining": (await tileRows()).length }
    result["09b env is not a number (default 90 days)"] = { ...await driver("cleanup", tileConfigDir, { TILE_SERVER_ERROR_RETENTION_DAYS: "abc" }), "remaining": (await tileRows()).length }
    result["09c 60 days by env"] = { ...await driver("cleanup", tileConfigDir, { TILE_SERVER_ERROR_RETENTION_DAYS: "60" }), "remaining": (await tileRows()).length }

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.error_reports`).catch(() => undefined)
    await cleanup().catch(() => undefined)
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}
