// Golden test for `kazamap balus`, which deletes the whole bundled setup (src/manager/balus.ts and balus in src/cli.ts).
// Not run on dev (uses only a throwaway DB and Redis dbs).
//
// - Refusals (nothing changes): non-bundled DB, non-bundled Redis, a TILE_SERVER_REDIS_URL that cannot be read, the db.yaml user is not a superuser, not a terminal and no --confirm, a wrong name for --confirm,
//   --yes (not accepted), --su-password without --su-user
// - Normal runs: the split setup (db.yaml has the app user) with --su-user and PGPASSWORD. Only the api, tile and tile-cache schemas are dropped; other schemas and public tables stay.
//   Only the configured db of the app and tile Redis is emptied; other dbs stay. In the app db, pausing the api queue (paused in meta) comes before FLUSHDB
//   (watched with MONITOR). tile-server (a fake HTTP server) is only read (GET). CONFIG_DIR is empty. [CLI_AUDIT] and the second-stage guidance
//
//   cd api && node ../plugin-api/gen.mjs --none && npx tsx test/golden/cli_balus.ts; node ../plugin-api/gen.mjs
//   (the core's expected output is from a build without packs)
//
// Creates and drops a throwaway golden_balus DB on the GOLDEN_SUPERUSER_URL cluster. Redis uses db 4 (app), db 3 (tile) and db 2 (checks that it is untouched) on 6380.
// GOLDEN_BALUS_REDIS_URL changes the host and port

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { spawn } from "node:child_process"
import { createServer, IncomingMessage, ServerResponse } from "node:http"
import { AddressInfo } from "node:net"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { Redis } from "ioredis"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "cli_balus.golden.json")
const REDIS = new URL(process.env.GOLDEN_BALUS_REDIS_URL ?? "redis://localhost:6380")
const REDIS_HOST = REDIS.hostname
const REDIS_PORT = Number(REDIS.port || 6379)
const APP_DB = 4
const TILE_DB = 3
const OTHER_DB = 2

const DB_NAME = "golden_balus"
const API_SCHEMA = "golden_bl"
const TILE_SCHEMA = "golden_bl_tile"
const CACHE_SCHEMA = "golden_bl_tile_cache"
const USER_SCHEMA = "golden_bl_userdata"
const APP_ROLE = "golden_bl_app"
const APP_PASSWORD = "golden-bl-app-password-1"
const TILE_KEY = "golden-balus-tile-key"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const SU_PASSWORD = decodeURIComponent(su.password)
const dbUrl = (database: string) => { const u = new URL(SUPERUSER_URL); u.pathname = `/${database}`; return u.toString() }

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()

const dropRole = async () => {
    if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [APP_ROLE])).rowCount) {
        await admin.query(`DROP ROLE ${APP_ROLE}`)
    }
}
const cleanup = async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`)
    await dropRole()
}

/** In the throwaway DB, creates the three schemas to drop and the things that stay (other schemas, public tables) */
const prepareDb = async () => {
    await cleanup()
    await admin.query(`CREATE DATABASE ${DB_NAME}`)
    await admin.query(`CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_PASSWORD}'`)
    const c = new pg.Client({ connectionString: dbUrl(DB_NAME) })
    await c.connect()
    try {
        for (const s of [API_SCHEMA, TILE_SCHEMA, CACHE_SCHEMA, USER_SCHEMA]) {
            await c.query(`CREATE SCHEMA ${s}`)
            await c.query(`CREATE TABLE ${s}.t1 (id int)`)
        }
        await c.query(`CREATE TABLE ${API_SCHEMA}.t2 (id int)`)
        await c.query(`CREATE VIEW ${CACHE_SCHEMA}.v1 AS SELECT 1 AS one`)
        await c.query(`CREATE TABLE public.golden_bl_user_table (id int)`)
        await c.query(`GRANT USAGE ON SCHEMA ${API_SCHEMA} TO ${APP_ROLE}`)
    } finally {
        await c.end()
    }
}

const schemasLeft = async (): Promise<string[]> => {
    const c = new pg.Client({ connectionString: dbUrl(DB_NAME) })
    await c.connect()
    try {
        const { rows } = await c.query<{ name: string }>(
            "SELECT nspname AS name FROM pg_catalog.pg_namespace WHERE nspname LIKE 'golden_bl%' ORDER BY 1")
        const pub = await c.query("SELECT 1 FROM pg_catalog.pg_tables WHERE schemaname = 'public' AND tablename = 'golden_bl_user_table'")
        return [...rows.map(r => r.name), ...(pub.rowCount ? ["public.golden_bl_user_table"] : [])]
    } finally {
        await c.end()
    }
}

// ---- Redis (app, tile, untouched db) ----
const redisOf = (db: number) => new Redis({ host: REDIS_HOST, port: REDIS_PORT, db })
const redisApp = redisOf(APP_DB)
const redisTile = redisOf(TILE_DB)
const redisOther = redisOf(OTHER_DB)
const seedRedis = async () => {
    await redisApp.flushdb()
    await redisTile.flushdb()
    await redisApp.set("session:golden-bl", "x")
    await redisApp.set("bull:ingest:golden", "x")
    await redisTile.set("bull:layer-build:golden", "x")
    await redisOther.set("golden-bl-keep", "x")
}
const redisState = async () => ({ app: await redisApp.dbsize(), tile: await redisTile.dbsize(), other_kept: await redisOther.exists("golden-bl-keep") === 1 })

// ---- Fake tile-server (GET /connection, GET /destinations) ----
const tileCalls: { method: string, path: string, auth: boolean, body?: unknown }[] = []
const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let s = ""; req.on("data", d => { s += d }); req.on("end", () => resolve(s)) })
const json = (res: ServerResponse, status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)) }
const tileServer = createServer(async (req, res) => {
    const raw = await readBody(req)
    const body = raw ? JSON.parse(raw) : undefined
    tileCalls.push({ method: req.method!, path: req.url!, auth: req.headers.authorization === `Bearer ${TILE_KEY}`, ...(body ? { body } : {}) })
    if (req.method === "GET" && req.url === "/connection") {
        return json(res, 200, { result: true, rows: [{ target: { host: su.hostname, port: Number(su.port || 5432), database: DB_NAME, user: APP_ROLE }, system_schema: TILE_SCHEMA, cache_schema: CACHE_SCHEMA }] })
    }
    if (req.method === "GET" && req.url === "/destinations") {
        return json(res, 200, { result: true, rows: [{ name: "public-s3", type: "s3", access: "admin", usages: ["seed"] }] })
    }
    return json(res, 404, { result: false })
})
await new Promise<void>(r => tileServer.listen(0, "127.0.0.1", () => r()))
const tileUrl = `http://127.0.0.1:${(tileServer.address() as AddressInfo).port}`

// ---- CONFIG_DIR (the api of the bundled setup; the db.yaml user is replaced by an argument) ----
const makeConfigDir = (dbUser: { user: string, password: string }) => {
    const dir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-balus-"))
    writeFileSync(path.join(dir, "db.yaml"), yaml.dump({
        host: su.hostname, port: Number(su.port || 5432), database: DB_NAME, ...dbUser, system_schema: API_SCHEMA, system_prefix: "",
    }))
    writeFileSync(path.join(dir, "redis.yaml"), yaml.dump({ host: REDIS_HOST, port: REDIS_PORT, db: APP_DB }))
    writeFileSync(path.join(dir, "auth.yaml"), yaml.dump({ type: "password" }))
    writeFileSync(path.join(dir, "INITIAL_ADMIN_CREDENTIALS.txt"), "golden\n")
    mkdirSync(path.join(dir, "sub"))
    writeFileSync(path.join(dir, "sub", "x.txt"), "x")
    return dir
}

const builtinDbUrl = (database = DB_NAME) => `postgres://${encodeURIComponent(SU_USER)}:unused@${su.hostname}:${su.port || 5432}/${database}`
const baseEnv: NodeJS.ProcessEnv = {
    ...process.env, FORCE_COLOR: "0", NO_COLOR: "1",
    BUILTIN_DB_INTERNAL_URL: builtinDbUrl(),
    BUILTIN_REDIS_INTERNAL_URL: `redis://${REDIS_HOST}:${REDIS_PORT}/0`,
    TILE_SERVER_REDIS_URL: `redis://${REDIS_HOST}:${REDIS_PORT}/${TILE_DB}`,
    TILE_SERVER_INTERNAL_URL: tileUrl,
    TILE_SERVER_API_KEY: TILE_KEY,
    TILE_SERVER_SYSTEM_SCHEMA: "",
    PGPASSFILE: "/nonexistent-golden-pgpass",
}
delete baseEnv.PGPASSWORD

const normalizeLine = (l: string, configDir: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()
    .split(configDir).join("<config_dir>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    .replace(new RegExp(`${_.escapeRegExp(su.hostname)}:${su.port || 5432}/`, "g"), "<db_host>/")
    .replace(new RegExp(`${_.escapeRegExp(REDIS_HOST)}:${REDIS_PORT}`, "g"), "<redis>")
    .replace(`admin user is ${SU_USER})`, "admin user is <su_user>)")

const cli = (args: string[], configDir: string, env: NodeJS.ProcessEnv = {}) => new Promise<{ exit: number | null, lines: string[] }>(resolve => {
    const child = spawn("npx", ["tsx", "src/cli.ts", "balus", ...args], { cwd: API_DIR, env: { ...baseEnv, CONFIG_DIR: configDir, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", exit => resolve({
        exit,
        lines: out.split("\n").map(l => normalizeLine(l, configDir)).filter(Boolean)
            .filter(l => !/^\(node:\d+\) Warning: |^\(Use `node --trace-warnings|injected env \(|^\[ioredis\]|^Usage:|^  kazamap |^status, queue and redis|^  add --api-url|^  or set KAZAMAP|^  It waits/.test(l)),
    }))
})

const state = async (configDir: string) => ({
    schemas: await schemasLeft(),
    redis: await redisState(),
    config_dir: existsSync(configDir) ? readdirSync(configDir).sort() : null,
})

const result: Record<string, unknown> = {}

await prepareDb()
await seedRedis()
const superDir = makeConfigDir({ user: SU_USER, password: SU_PASSWORD })
const appDir = makeConfigDir({ user: APP_ROLE, password: APP_PASSWORD })

// ---- Refusals (nothing changes) ----
result.not_builtin_db = await cli(["--confirm", API_SCHEMA], superDir, { BUILTIN_DB_INTERNAL_URL: builtinDbUrl("some_other_db") })
result.not_builtin_redis = await cli(["--confirm", API_SCHEMA], superDir, { BUILTIN_REDIS_INTERNAL_URL: `redis://${REDIS_HOST}:${REDIS_PORT + 1}/0` })
result.tile_redis_unreadable = await cli(["--confirm", API_SCHEMA], superDir, { TILE_SERVER_REDIS_URL: `redis://:50%off@${REDIS_HOST}:${REDIS_PORT}/${TILE_DB}` })
result.not_superuser = await cli(["--confirm", API_SCHEMA], appDir)
result.no_tty_without_confirm = await cli([], superDir)
result.confirm_mismatch = await cli(["--confirm", "kazamap"], superDir)
result.yes_is_not_accepted = await cli(["--yes"], superDir)
result.su_password_without_su_user = await cli(["--su-password", "x"], superDir)
result.tile_calls_before = tileCalls.splice(0).map(c => `${c.method} ${c.path}${c.auth ? "" : " (no key)"}`)
result.state_after_refusals = await state(superDir)

// ---- Normal run: the split setup (db.yaml has the app user) with the admin user ----
// Capture writes to the app db with MONITOR (order of the queue pause = paused in meta, and FLUSHDB)
const monitorLog: string[] = []
const monitorBase = new Redis({ host: REDIS_HOST, port: REDIS_PORT })
const monitor = await monitorBase.monitor()
monitor.on("monitor", (_time: string, args: string[], _source: string, database: string) => {
    if (Number(database) !== APP_DB) { return }
    const cmd = String(args[0]).toLowerCase()
    if (cmd === "flushdb") { monitorLog.push("flushdb") }
    if (cmd === "hset" && /:meta$/.test(String(args[1])) && args.slice(2).includes("paused")) { monitorLog.push(`pause ${String(args[1]).replace(/^bull:|:meta$/g, "")}`) }
})
result.run = await cli(["--su-user", SU_USER, "--confirm", API_SCHEMA], appDir, { PGPASSWORD: SU_PASSWORD })
await new Promise(r => setTimeout(r, 300))
monitor.disconnect()
monitorBase.disconnect()
result.app_redis_writes = monitorLog
result.tile_calls = tileCalls.splice(0).map(c => `${c.method} ${c.path}${c.auth ? "" : " (no key)"}`)
result.state_after_run = await state(appDir)

await cleanup()
await redisApp.flushdb()
await redisTile.flushdb()
await redisOther.del("golden-bl-keep")
redisApp.disconnect()
redisTile.disconnect()
redisOther.disconnect()
await admin.end()
tileServer.close()

compareGolden(GOLDEN_PATH, result)
