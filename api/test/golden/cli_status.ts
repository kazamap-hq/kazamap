// Golden test for the status check (src/manager/status.ts, kazamap status and kazamap migrate in src/cli.ts,
// GET /healthz in app.ts, GET /system/status in service/system.ts).
//
// - kazamap status --json: DB (SELECT 1 and version), Redis, api queues, tile-server (a local fake /status), whether it is waiting for the first admin. Exit code 0 when ok
// - When tile-server returns 401 or is down, Redis is unreachable, or the mail destination is unreachable: problems, the overall status, and exit code 1
// - The order of the plain (non --json) display
// - GET /healthz: anyone gets only result and status. ?detail=1 needs the monitoring token (status.token in app.yaml; ${KZ_ENV_...} too)
//   (missing, wrong, no token configured, or shorter than 16 characters gives 401). app.yaml validation and the secrets table
// - The mail check reuses the previous result within its interval
// - GET /system/status: admin only (role: admin; API keys also allowed)
// - kazamap migrate: passes its arguments straight to migrate and returns its exit code (only checks that bad arguments stop it; the version upgrade itself is not run)
//
//   cd api && node ../plugin-api/gen.mjs --none && npx tsx test/golden/cli_status.ts; node ../plugin-api/gen.mjs
//   (the core's expected output is from a build without packs)
//
// Only reads the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL, default redis://localhost:6380/15); writes nothing.
// Queue counts vary with jobs left by other goldens, so only the queue names and the shape of the counts are checked

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { spawn } from "node:child_process"
import { createServer, Server } from "node:http"
import { AddressInfo } from "node:net"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const GOLDEN_PATH = path.join(HERE, "cli_status.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const TOKEN = "golden-status-token-0123456789"

setupConfig({})
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
const writeRedis = (port: number) => writeFileSync(path.join(configDir, "redis.yaml"),
    yaml.dump({ host: REDIS_URL.hostname, port, db: Number(REDIS_URL.pathname.slice(1) || 0) }))
writeRedis(Number(REDIS_URL.port || 6379))
const writeApp = (app: Record<string, unknown>) => writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))

// A fake tile-server (returns /status; mode switches between 401 and down)
let tileMode: "ok" | "degraded" | "unauthorized" = "ok"
let tileAuth: string | undefined
const tileServer: Server = createServer((req, res) => {
    tileAuth = req.headers.authorization
    if (req.url !== "/status") { res.writeHead(404).end(); return }
    if (tileMode === "unauthorized") { res.writeHead(401).end(); return }
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ result: true, status: tileMode, checked_at: "2026-12-13T00:00:00.000Z", redis: { ok: true, latency_ms: 1 }, tenants: {}, queues: {}, problems: tileMode === "ok" ? [] : ["queue layer-build: stalled"] }))
})
await new Promise<void>(r => tileServer.listen(0, "127.0.0.1", () => r()))
const tilePort = (tileServer.address() as AddressInfo).port
// A closed port (an unreachable destination)
const closedPort = await new Promise<number>(r => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)) }) })

const baseEnv = {
    ...process.env, CONFIG_DIR: configDir, FORCE_COLOR: "0", NO_COLOR: "1",
    TILE_SERVER_INTERNAL_URL: `http://127.0.0.1:${tilePort}/`, TILE_SERVER_API_KEY: "golden-tile-key",
}

const normalizeLine = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, "").trimEnd()
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>")
    .replace(/\b\d+ ms\b/g, "<n> ms")
    .replace(/(waiting|active|delayed|prioritized|paused|failed|completed) \d+/g, "$1 <n>")
    .replace(/oldest waiting \d+ s/g, "oldest waiting <n> s")
    .replace(/\(db [\d.]+, api [\d.]+\)/, "(db <v>, api <v>)")

/** Runs the CLI in a child process (stdin is not a terminal) */
const runCli = (args: string[], env: Record<string, string | undefined> = {}) => new Promise<{ exit: number | null, out: string }>(resolve => {
    const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: API_DIR, env: { ...baseEnv, ...env }, stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    child.stdout.on("data", d => { out += d })
    child.stderr.on("data", d => { out += d })
    child.on("close", exit => resolve({ exit, out }))
})

const lines = (out: string) => out.split("\n").map(normalizeLine).filter(Boolean)
    // Environment noise (Node warnings, dotenvx notices, ioredis connection-failure messages) is not CLI output, so it is removed
    .filter(l => !/^\(node:\d+\) Warning: |^\(Use `node --trace-warnings|injected env \(|^\[ioredis\]|^\s+at |^Error: connect|^\s*(errno|code|syscall|address|port):|^\}$/.test(l))

const check = (r: { ok: boolean, latency_ms: number | null, error?: string } | null) =>
    r === null ? null : { ok: r.ok, latency_ms: r.latency_ms === null ? null : "<n>", ...(r.error !== undefined ? { error: r.error } : {}) }

/** Makes the --json output comparable (masks times, milliseconds and counts) */
const statusJson = async (env: Record<string, string | undefined> = {}) => {
    const { exit, out } = await runCli(["status", "--json"], env)
    const start = out.indexOf("{\n")
    const j = JSON.parse(out.slice(start))
    return {
        exit,
        status: j.status,
        checked_at: typeof j.checked_at === "string" ? "<time>" : j.checked_at,
        has_process: "process" in j,
        db: j.db === null ? null : { ...check(j.db), version: j.db.version ? { status: j.db.version.status, same: j.db.version.db === j.db.version.api } : null },
        redis: check(j.redis),
        mail: check(j.mail),
        // Queue names and each queue's entries (counts only as number or not; stalled depends on the count, so it is not checked)
        queues: j.queues === null ? null : Object.keys(j.queues),
        queue_fields: j.queues === null ? null : _.uniq(Object.values(j.queues as Record<string, Record<string, unknown>>).map(q =>
            Object.entries(q).map(([f, v]) => `${f}:${typeof v === "number" ? "number" : v === null ? "null" : typeof v}`.replace(/^oldest_waiting_sec:.*/, "oldest_waiting_sec:number|null")).join(","))),
        tile_server: j.tile_server === null ? null : { ...check(j.tile_server), http_status: j.tile_server.http_status, status: j.tile_server.status, detail_status: j.tile_server.detail?.status },
        auth: j.auth,
        first_admin_waiting: j.first_admin_waiting,
        problems: (j.problems as string[]).map(normalizeLine),
    }
}

const result: Record<string, unknown> = {}
try {
    // --- kazamap status ---
    result["status: everything reachable (no mail)"] = await statusJson()
    result["status: sends the api key to tile-server as a Bearer token"] = tileAuth
    tileMode = "degraded"
    result["status: tile-server is degraded"] = await statusJson()
    tileMode = "unauthorized"
    result["status: tile-server returns 401"] = await statusJson()
    tileMode = "ok"
    result["status: tile-server is down"] = await statusJson({ TILE_SERVER_INTERNAL_URL: `http://127.0.0.1:${closedPort}` })
    result["status: tile-server is unknown"] = await statusJson({ TILE_SERVER_INTERNAL_URL: "" })
    writeApp({ mail: { transport: "smtp", host: "127.0.0.1", port: closedPort, from: "kazamap@example.jp" } })
    result["status: the mail destination is unreachable (nothing is sent)"] = await statusJson()
    writeApp({})
    writeRedis(closedPort)
    result["status: Redis is unreachable"] = await statusJson()
    writeRedis(Number(REDIS_URL.port || 6379))
    const text = await runCli(["status"])
    result["status: display"] = { exit: text.exit, lines: lines(text.out) }
    const bad = await runCli(["status", "extra"])
    result["status: argument error"] = { exit: bad.exit, lines: lines(bad.out).slice(0, 2) }

    // --- kazamap migrate (arguments are passed through; the exit code is returned) ---
    const mig = await runCli(["migrate", "--no-such-option"])
    result["migrate: migrate stops on bad arguments"] = {
        exit: mig.exit,
        audit: lines(mig.out).filter(l => l.startsWith("[CLI_AUDIT]")),
        migrate_rejected: /no-such-option|Unknown option/i.test(mig.out),
    }

    // --- GET /healthz and GET /system/status (in process) ---
    process.env.TILE_SERVER_INTERNAL_URL = baseEnv.TILE_SERVER_INTERNAL_URL
    process.env.TILE_SERVER_API_KEY = baseEnv.TILE_SERVER_API_KEY
    const { HealthzHandler, StartStatusMonitor, StopStatusMonitor, LatestStatus } = await import("@src/manager/status")
    const { Services } = await import("@src/service/index")
    const call = (query: Record<string, string>, authorization?: string) => {
        const out: { statusCode: number, body?: Record<string, unknown> } = { statusCode: 200 }
        const res: any = { setHeader() { return res }, status(c: number) { out.statusCode = c; return res }, json(b: Record<string, unknown>) { out.body = b; return res }, end() { return res } }
        HealthzHandler({ query, headers: authorization ? { authorization } : {} } as any, res)
        const body = out.body ? { ...out.body, ...(out.body.checked_at ? { checked_at: "<time>" } : {}) } : undefined
        return { statusCode: out.statusCode, keys: body ? Object.keys(body) : null, status: body?.status, result: body?.result }
    }
    // Make the api read the app.yaml just written (a running api re-reads every CONFIG_RECHECK_MS)
    const { Get: ConfigGet } = await import("kazamap-shared/helpers/config")
    const setApp = async (app: Record<string, unknown>) => { writeApp(app); ConfigGet("app", true) }
    await setApp({})
    result["healthz: before the check"] = call({})
    StartStatusMonitor()
    for (let i = 0; i < 100 && !LatestStatus(); i++) { await new Promise(r => setTimeout(r, 100)) }
    result["healthz: anyone"] = call({})
    result["healthz: detail, no token configured"] = call({ detail: "1" }, `Bearer ${TOKEN}`)
    await setApp({ status: { token: TOKEN } })
    result["healthz: detail, no token"] = call({ detail: "1" })
    result["healthz: detail, wrong token"] = call({ detail: "1" }, "Bearer wrong-token")
    result["healthz: detail, monitoring token (status.token in app.yaml)"] = call({ detail: "1" }, `Bearer ${TOKEN}`)
    result["healthz: detail=true is also detailed"] = call({ detail: "true" }, `bearer ${TOKEN}`)
    process.env.KZ_ENV_GOLDEN_STATUS_TOKEN = TOKEN
    await setApp({ status: { token: "${KZ_ENV_GOLDEN_STATUS_TOKEN}" } })
    result["healthz: detail, ${KZ_ENV_...} token"] = call({ detail: "1" }, `Bearer ${TOKEN}`)
    await setApp({ status: { token: "short-token" } })
    result["healthz: detail, a short token written by hand does not work"] = call({ detail: "1" }, "Bearer short-token")
    await setApp({})
    await StopStatusMonitor()
    // app.yaml validation (status.token is at least 16 characters or ${KZ_ENV_...})
    const { CheckAppConfig } = await import("@src/manager/setup/app")
    const base = { cors: false, tile_server_endpoint: "/tiles" }
    result["app.yaml validation: status.token"] = {
        "16 characters or more": await CheckAppConfig({ ...base, status: { token: TOKEN } }),
        "short": await CheckAppConfig({ ...base, status: { token: "short-token" } }),
        "environment variable reference": await CheckAppConfig({ ...base, status: { token: "${KZ_ENV_STATUS_TOKEN}" } }),
        "not a string": await CheckAppConfig({ ...base, status: { token: 12345678901234567 } }),
    }
    // It is in the secrets table (masked in GET /setup/current and encrypted)
    const { MaskSecrets } = await import("kazamap-shared/setup/secrets")
    result["secrets table: status.token is masked"] = MaskSecrets("app", { status: { token: TOKEN } })

    // Mail: the interval check (inProcess) reuses the previous result for API_STATUS_MAIL_INTERVAL_SEC. The CLI (inProcess: false) and settings changes check again
    const { SetMailTransport } = await import("@src/manager/mail")
    const { CollectStatus } = await import("@src/manager/status")
    let verifies = 0
    SetMailTransport({ verifySmtp: async () => { verifies++ } })
    await setApp({ mail: { transport: "smtp", host: "smtp.example.jp", port: 587, from: "kazamap@example.jp" } })
    const mailCounts: Record<string, unknown> = {}
    mailCounts["1st time"] = [(await CollectStatus()).mail?.ok, verifies]
    mailCounts["2nd time (within the interval) gives the previous result"] = [(await CollectStatus()).mail?.ok, verifies]
    mailCounts["inProcess: false, as the CLI does, always checks"] = [(await CollectStatus({ inProcess: false })).mail?.ok, verifies]
    await setApp({ mail: { transport: "smtp", host: "smtp2.example.jp", port: 587, from: "kazamap@example.jp" } })
    mailCounts["checks again when the config changes"] = [(await CollectStatus()).mail?.ok, verifies]
    result["number of mail checks (ok; number of VerifyMail calls)"] = mailCounts
    SetMailTransport(null)
    await setApp({})
    await StopStatusMonitor()

    const def = Services.system.get_status as [Function, Record<string, unknown>]
    result["GET /system/status endpoint settings"] = def[1]
    const r = await def[0]({}, {})
    result["GET /system/status contents"] = { statusCode: r.statusCode ?? 200, keys: Object.keys(r.body ?? {}), rows_keys: Object.keys(r.body?.rows?.[0] ?? {}) }
} finally {
    tileServer.close()
    const { Close } = await import("kazamap-shared/helpers/db")
    const Redis = await import("kazamap-shared/helpers/redis")
    await Close().catch(() => undefined)
    await Redis.Close().catch(() => undefined)
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
