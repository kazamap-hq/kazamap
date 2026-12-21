// Golden test for the server-admin queue and redis commands (src/manager/server_admin.ts, src/cli/admin_backend.ts, kazamap queue and kazamap redis in src/cli.ts,
// and /system/queues* and /system/redis* in service/system.ts).
//
// - Direct (Redis reachable): queue list (counts, contents, --state), retry, clean (periodic jobs are not removed; only --active removes running jobs), redis info, redis flush --sessions
//   (only sessions are removed; other keys stay), the confirmation yes (--yes is required when not a TTY), [CLI_AUDIT], argument errors
// - Automatic switching: when Redis is unreachable and a URL and key are set, go through the api (one line says which way ran). With no URL or key, print guidance and fail.
//   Only one of them, or a non-URL value, is an error. When the api returns 401. status also reads the api's GET /system/status
// - The api endpoints: settings (role: admin; API keys also allowed), dry_run changes nothing, [SYSTEM_AUDIT], the delete POST is 403 with an MCP token, unknown queues, unknown endpoints
//
//   cd api && node ../plugin-api/gen.mjs --none && npx tsx test/golden/cli_queue_redis.ts; node ../plugin-api/gen.mjs
//   (the core's expected output is from a build without packs)
//
// Redis is dev's 6380 db 4 (used only by this golden; emptied at the start; GOLDEN_QUEUE_REDIS_URL changes it). The DB is not read (db.yaml is placed because Services is imported)

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { spawn } from "node:child_process"
import { createServer, IncomingMessage, Server } from "node:http"
import { AddressInfo } from "node:net"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { captureAuditLogs, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "cli_queue_redis.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_QUEUE_REDIS_URL ?? "redis://localhost:6380/4")
const REDIS_DB = Number(REDIS_URL.pathname.slice(1) || 0)
const API_KEY = "kz_golden-server-admin-key"

setupConfig({})
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: REDIS_DB }))

// A closed port (an unreachable Redis), and a CONFIG_DIR that holds only that redis.yaml (instead of running the CLI outside the api)
const closedPort = await new Promise<number>(r => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)) }) })
const outsideDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-outside-"))
writeFileSync(path.join(outsideDir, "redis.yaml"), yaml.dump({ host: "127.0.0.1", port: closedPort, db: 0 }))

const baseEnv = { ...process.env, CONFIG_DIR: configDir, FORCE_COLOR: "0", NO_COLOR: "1", KAZAMAP_API_URL: "", KAZAMAP_API_KEY: "" }

const normalizeLine = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>")
    .replace(/\b\d+ ms\b/g, "<n> ms")
    .replace(/repeat:\S+/g, "repeat:<id>")
    .replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>")
    .replace(/oldest waiting \d+ s/g, "oldest waiting <n> s")

/** Runs the CLI in a child process (stdin is not a terminal) */
const runCli = (args: string[], env: Record<string, string | undefined> = {}) => new Promise<{ exit: number | null, out: string }>(resolve => {
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: API_DIR, env: { ...baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", exit => resolve({ exit, out }))
})

const lines = (out: string) => out.split("\n").map(normalizeLine).filter(Boolean)
    .filter(l => !/^\(node:\d+\) Warning: |^\(Use `node --trace-warnings|injected env \(|^\[ioredis\]|^\s+at |^Error: connect|^\s*(errno|code|syscall|address|port):|^\}$/.test(l))
const cli = async (args: string[], env: Record<string, string | undefined> = {}) => {
    const r = await runCli(args, env)
    return { exit: r.exit, lines: lines(r.out) }
}
/** The --json output (skipping a leading one-line notice if any) */
const cliJson = async (args: string[], env: Record<string, string | undefined> = {}) => {
    const r = await runCli(args, env)
    const start = r.out.indexOf("{\n")
    return { exit: r.exit, before: lines(r.out.slice(0, Math.max(0, start))), json: start < 0 ? null : JSON.parse(r.out.slice(start)) }
}

// ---- Prepare Redis (queue jobs, sessions, other keys) ----
const { Queue, Worker } = await import("bullmq")
const { default: IORedis } = await import("ioredis")
const seedConn = new IORedis({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: REDIS_DB, maxRetriesPerRequest: null })
await seedConn.flushdb()
const ingest = new Queue("ingest", { connection: seedConn })

const seed = async () => {
    await ingest.obliterate({ force: true })
    // Two failed jobs (made to fail in a worker, then stopped)
    const worker = new Worker("ingest", async job => { throw new Error(`boom ${job.id}`) }, { connection: seedConn.duplicate(), autorun: true })
    const failed = new Promise<void>(resolve => { let n = 0; worker.on("failed", () => { if (++n === 2) { resolve() } }) })
    await ingest.add("ingest", { import_id: "GOLD-Q-FAIL1" }, { jobId: "GOLD-Q-FAIL1", attempts: 1 })
    await ingest.add("ingest", { import_id: "GOLD-Q-FAIL2" }, { jobId: "GOLD-Q-FAIL2", attempts: 1 })
    await failed
    await worker.close()
    // Two waiting jobs, and a periodic job (the job scheduler of a scheduled run; the next run is delayed)
    await ingest.add("ingest", { import_id: "GOLD-Q-WAIT1" }, { jobId: "GOLD-Q-WAIT1" })
    await ingest.add("ingest", { import_id: "GOLD-Q-WAIT2" }, { jobId: "GOLD-Q-WAIT2" })
    await ingest.upsertJobScheduler("sync:GOLD-SCHEDULE", { pattern: "0 0 1 1 *", tz: "UTC" }, { name: "sync", data: { schedule_uid: "GOLD-SCHEDULE" } })
}
const seedSessions = async () => {
    await seedConn.set("session:GOLD-S1", "{}", "EX", 600)
    await seedConn.set("session:GOLD-S2", "{}", "EX", 600)
    await seedConn.sadd("user_sessions:GOLD-U1", "GOLD-S1")
    await seedConn.set("kazamap:golden:keep", "1", "EX", 600)
}
const keysOf = async (pattern: string) => (await seedConn.keys(pattern)).sort()

// ---- The api endpoints (local HTTP; calls the system service functions as a request made with an admin API key; the router's marks are checked separately) ----
const audits = captureAuditLogs()
const { Services } = await import("@src/service/index")
const { RunService } = await import("./common")
let apiReplyOverride: number | null = null
let apiAuth: string | undefined
const readBody = (req: IncomingMessage) => new Promise<string>(resolve => { let b = ""; req.on("data", d => { b += d }); req.on("end", () => resolve(b)) })
const apiServer: Server = createServer(async (req, res) => {
    apiAuth = req.headers.authorization
    const url = new URL(req.url ?? "/", "http://localhost")
    const send = (status: number, body: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body)) }
    if (apiReplyOverride) { return send(apiReplyOverride, { result: false, rows: [], position: "ROUTER", reason: "permission_denied" }) }
    if (req.headers.authorization !== `Bearer ${API_KEY}`) { return send(401, { result: false, rows: [], position: "AUTH_GATEWAY", reason: "invalid_api_key" }) }
    const [prefix, service, name, ...sub] = url.pathname.split("/").filter(Boolean)
    const def = prefix === "api" && service === "system" ? (Services.system as Record<string, unknown>)[`${req.method!.toLowerCase()}_${name}`] : undefined
    if (!def) { return send(404, { result: false, rows: [], reason: "not_found" }) }
    const raw = await readBody(req)
    const event = { headers: req.headers, userInfo: { user: { uid: "GOLD-ADMIN", role: "admin", isApi: true, apiKeyUid: "GOLD-KEY", pgRole: null } } }
    const r = await RunService(def, { path: sub, queryString: Object.fromEntries(url.searchParams), data: raw ? JSON.parse(raw) : undefined }, event)
    send(r.statusCode ?? 200, r.body)
})
await new Promise<void>(r => apiServer.listen(0, "127.0.0.1", () => r()))
const apiUrl = `http://127.0.0.1:${(apiServer.address() as AddressInfo).port}/api`
const outside = { CONFIG_DIR: outsideDir }
const viaApi = { ...outside, KAZAMAP_API_URL: apiUrl, KAZAMAP_API_KEY: API_KEY }

const result: Record<string, unknown> = {}
try {
    await seed()
    await seedSessions()

    // ---- Direct ----
    result["direct: queue list (counts)"] = await cli(["queue", "list"])
    result["direct: queue list ingest (all but completed)"] = await cli(["queue", "list", "ingest"])
    result["direct: queue list ingest --state failed --limit 1"] = await cli(["queue", "list", "ingest", "--state", "failed", "--limit", "1"])
    result["direct: queue list --json"] = await cliJson(["queue", "list", "--json"]).then(r => ({ exit: r.exit, before: r.before, ingest: r.json?.queues?.ingest && _.omit(r.json.queues.ingest, ["oldest_waiting_sec", "stalled"]), queues: Object.keys(r.json?.queues ?? {}) }))
    result["direct: argument errors"] = {
        "--state only": await cli(["queue", "list", "--state", "failed"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 2) })),
        "unknown state": await cli(["queue", "list", "ingest", "--state", "nope"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) })),
        "unknown queue": await cli(["queue", "list", "layer-build"]),
        "two kinds for clean": await cli(["queue", "clean", "ingest", "--failed", "--all"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) })),
        "no kind for clean": await cli(["queue", "clean", "ingest"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) })),
        "flush without --sessions": await cli(["redis", "flush"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) })),
    }
    result["direct: retry needs --yes when not a TTY"] = await cli(["queue", "retry", "ingest"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 3) }))
    result["direct: retry of a job that has not failed"] = await cli(["queue", "retry", "ingest", "GOLD-Q-WAIT1", "--yes"])
    result["direct: retry one"] = await cli(["queue", "retry", "ingest", "GOLD-Q-FAIL1", "--yes"])
    result["direct: failed after retry"] = await cli(["queue", "list", "ingest", "--state", "failed"])
    result["direct: clean --waiting (periodic jobs are kept)"] = await cli(["queue", "clean", "ingest", "--waiting", "--yes"])
    result["direct: contents after clean"] = await cli(["queue", "list", "ingest"])
    result["direct: clean --failed"] = await cli(["queue", "clean", "ingest", "--failed", "--yes"])
    result["direct: nothing to remove with clean"] = await cli(["queue", "clean", "ingest", "--failed", "--yes"])
    result["direct: redis info --json"] = await cliJson(["redis", "info", "--json"]).then(r => ({
        exit: r.exit, before: r.before, ok: r.json?.ok, version: typeof r.json?.version, used_memory: typeof r.json?.used_memory_bytes, prefix: r.json?.prefix,
        // The number of keys under bull: depends on BullMQ internals, so only the names
        prefixes: (r.json?.prefixes ?? []).map((p: { prefix: string, keys: number }) => p.prefix.startsWith("bull:") ? p.prefix : `${p.prefix} ${p.keys}`).sort(),
        truncated: r.json?.truncated,
    }))
    result["direct: redis info (top of the display)"] = await cli(["redis", "info"]).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 2).map(l => l.replace(/version \S+/, "version <v>")) }))
    result["direct: redis flush --sessions"] = await cli(["redis", "flush", "--sessions", "--yes"])
    result["direct: keys after flush"] = { session: await keysOf("session:*"), user_sessions: await keysOf("user_sessions:*"), other: await keysOf("kazamap:*") }

    // Deleting a running import with --active: first put the cancel signal (the same Redis key as cancelling on screen), then delete
    let release: () => void = () => undefined
    const held = new Promise<void>(r => { release = r })
    const activeWorker = new Worker("ingest", async () => { await held }, { connection: seedConn.duplicate(), autorun: true, lockDuration: 60_000 })
    const started = new Promise<void>(resolve => activeWorker.on("active", () => resolve()))
    await ingest.add("ingest", { import_id: "GOLD-Q-ACT1" }, { jobId: "GOLD-Q-ACT1", attempts: 1 })
    await started
    result["direct: clean --active (imports get a cancel signal)"] = await cli(["queue", "clean", "ingest", "--active", "--yes"])
    result["direct: after --active"] = { cancel_key: await keysOf("kazamap:ingest:cancel:*"), job: await ingest.getJobState("GOLD-Q-ACT1") }
    release()
    await activeWorker.close(true)
    await seedConn.del("kazamap:ingest:cancel:GOLD-Q-ACT1")

    // ---- Automatic switching (a CLI that cannot reach Redis) ----
    await seed()
    await seedSessions()
    result["outside: no URL and no key"] = await cli(["queue", "list"], outside)
    result["outside: URL only"] = await cli(["queue", "list", "--api-url", apiUrl], outside).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) }))
    result["outside: not a URL"] = await cli(["queue", "list", "--api-url", "ftp://x", "--api-key", API_KEY], outside).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) }))
    result["outside: credentials in the URL"] = await cli(["queue", "list", "--api-url", "http://u:p@127.0.0.1/api", "--api-key", API_KEY], outside).then(r => ({ exit: r.exit, lines: r.lines.slice(0, 1) }))
    result["api: queue list (by environment variables)"] = await cli(["queue", "list"], viaApi)
    result["api: sends the key as a Bearer token"] = apiAuth === `Bearer ${API_KEY}`
    result["api: queue list ingest --state failed (by arguments)"] = await cli(["queue", "list", "ingest", "--state", "failed", "--api-url", apiUrl, "--api-key", API_KEY], outside)
    result["api: unknown queue"] = await cli(["queue", "list", "layer-build"], viaApi)
    result["api: retry"] = await cli(["queue", "retry", "ingest", "--yes"], viaApi)
    result["api: clean --all (periodic jobs are kept)"] = await cli(["queue", "clean", "ingest", "--all", "--yes"], viaApi)
    result["api: contents after clean"] = await cli(["queue", "list", "ingest"], viaApi)
    result["api: redis info"] = await cliJson(["redis", "info", "--json"], viaApi).then(r => ({ exit: r.exit, before: r.before, ok: r.json?.ok, has_session: (r.json?.prefixes ?? []).some((p: { prefix: string }) => p.prefix === "session:") }))
    result["api: redis flush --sessions"] = await cli(["redis", "flush", "--sessions", "--yes"], viaApi)
    result["api: keys after flush"] = { session: await keysOf("session:*"), other: await keysOf("kazamap:*") }
    result["api: status is GET /system/status"] = await cliJson(["status", "--json"], viaApi).then(r => ({ exit: r.exit, before: r.before, status: r.json?.status, auth: r.json?.auth }))
    result["outside: status goes direct as before when there is no URL"] = await cliJson(["status", "--json"], outside).then(r => ({ exit: r.exit, before: r.before, redis: r.json?.redis?.ok }))
    result["api: wrong key (401)"] = await cli(["queue", "list"], { ...viaApi, KAZAMAP_API_KEY: "kz_wrong" })
    apiReplyOverride = 403
    result["api: 403"] = await cli(["queue", "list"], viaApi)
    apiReplyOverride = null
    result["api audit ([SYSTEM_AUDIT])"] = audits.take().filter(a => a.tag === "[SYSTEM_AUDIT]")

    // ---- The api endpoints themselves ----
    const sys = Services.system as Record<string, [Function, Record<string, unknown>]>
    result["endpoint settings"] = Object.fromEntries(["get_queues", "post_queues", "get_redis", "post_redis"].map(k => [k, sys[k][1]]))
    const admin = { headers: {}, userInfo: { user: { uid: "GOLD-ADMIN", role: "admin", isApi: true, apiKeyUid: "GOLD-KEY", pgRole: null } } }
    const mcp = { headers: {}, userInfo: { user: { uid: "GOLD-ADMIN", role: "admin", isApi: true, mcpGrantUid: "GOLD-GRANT", pgRole: null } } }
    const brief = (r: { statusCode?: number, body?: any }) => ({ statusCode: r.statusCode ?? 200, ...(r.body?.result === false ? { reason: r.body.reason } : { rows: r.body?.rows }) })
    await seed()
    await seedSessions()
    result["endpoint: dry_run changes nothing"] = {
        clean: brief(await RunService(sys.post_queues, { path: ["ingest", "clean"], data: { kind: "waiting", dry_run: true } }, admin)),
        retry: brief(await RunService(sys.post_queues, { path: ["ingest", "retry"], data: { dry_run: true } }, admin)),
        flush: brief(await RunService(sys.post_redis, { path: ["flush_sessions"], data: { dry_run: true } }, admin)),
        counts: _.pick((await ingest.getJobCounts("waiting", "failed", "delayed")), ["waiting", "failed", "delayed"]),
        sessions: await keysOf("session:*"),
        audit: audits.take().length,
    }
    result["endpoint: the deleting POST is 403 with an MCP token"] = {
        clean: brief(await RunService(sys.post_queues, { path: ["ingest", "clean"], data: { kind: "failed" } }, mcp)),
        flush: brief(await RunService(sys.post_redis, { path: ["flush_sessions"], data: {} }, mcp)),
        "reading is allowed": (await RunService(sys.get_queues, { path: [] }, mcp)).statusCode ?? 200,
    }
    result["endpoint: errors"] = {
        "unknown endpoint": brief(await RunService(sys.post_queues, { path: ["ingest", "pause"], data: {} }, admin)),
        "unknown kind": brief(await RunService(sys.post_queues, { path: ["ingest", "clean"], data: { kind: "everything" } }, admin)),
        "unknown queue": brief(await RunService(sys.post_queues, { path: ["nope", "clean"], data: { kind: "failed" } }, admin)),
        "job that has not failed": brief(await RunService(sys.post_queues, { path: ["ingest", "retry"], data: { job_id: "GOLD-Q-WAIT1" } }, admin)),
        "unknown endpoint under redis": brief(await RunService(sys.post_redis, { path: ["flushall"], data: {} }, admin)),
        "limit is not a number": brief(await RunService(sys.get_queues, { path: ["ingest"], queryString: { limit: "x" } }, admin)),
    }
} finally {
    apiServer.close()
    await ingest.obliterate({ force: true }).catch(() => undefined)
    await seedConn.flushdb().catch(() => undefined)
    await ingest.close().catch(() => undefined)
    await seedConn.quit().catch(() => undefined)
    const { CloseServerAdmin } = await import("@src/manager/server_admin")
    const { CloseStatusQueues } = await import("@src/manager/status")
    const { Close } = await import("kazamap-shared/helpers/db")
    const Redis = await import("kazamap-shared/helpers/redis")
    await CloseServerAdmin().catch(() => undefined)
    await CloseStatusQueues().catch(() => undefined)
    await Close().catch(() => undefined)
    await Redis.Close().catch(() => undefined)
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
