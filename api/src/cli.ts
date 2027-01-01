import "./dotenv_quiet"
import "ansuko/plugins/prototype"
import { parseArgs } from "node:util"
import { createInterface } from "node:readline/promises"
import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import clc from "cli-color"
import { Close as DBClose, First, ValidConfig as DBValidConfig } from "kazamap-shared/helpers/db"
import { Close as RedisClose, ValidConfig as RedisValidConfig } from "kazamap-shared/helpers/redis"
import { getAuthConfig } from "@src/manager/auth_config"
import { CancelFirstAdmin, FIRST_ADMIN_AUTH_TYPES, FirstAdminSetupUrl, HasOtherAdmin, IssueFirstAdminSetup, ReadFirstAdminClaim, UsesFirstAdmin } from "@src/manager/first_admin"
import { ResendRasterStyles } from "@src/manager/raster_style"
import { GenerateTileTokenKeyPair } from "kazamap-shared/helpers/tile_token"
import { CREDENTIALS_FILE_NAME, LOCAL_ADMIN_USERNAME } from "@src/manager/local_admin"
import { FindLocalAdmin, ResetLocalAdminPassword } from "@src/manager/local_admin_reset"
import { IssuePasswordLink, LoadPasswordUser } from "@src/manager/password_reset"
import { existsSync } from "node:fs"
import { spawn } from "node:child_process"
import { CheckResult, QueueReport, StatusReport } from "@src/manager/status"
import { QUEUE_CLEAN_KINDS, QUEUE_LIST_STATES, ServerAdminError } from "@src/manager/server_admin"
import { AdminBackend, API_OPTIONS, ApiTargetOf, SelectBackend } from "@src/cli/admin_backend"
import { BalusError, BalusSchemas, CountSchemaObjects, OpenBalusDb, PlanBalus, RunBalus } from "@src/manager/balus"
import { SuPassword } from "kazamap-shared/helpers/su_password"
import { ParseDbUrl } from "kazamap-shared/setup/connection"
import path from "node:path"

/**
 * The api's server admin CLI `kazamap`. Runs inside the api container (`docker compose exec api kazamap ...`, or
 * `docker compose run --rm api kazamap ...` when it is stopped), with the same CONFIG_DIR and the same network reach as the api.
 * When the CLI runs outside the api (host, bastion, another task) and cannot reach Redis, queue, redis and status go through the api's
 * /system/* with an admin's API key (--api-url and --api-key, or KAZAMAP_API_URL and KAZAMAP_API_KEY; waits KAZAMAP_REDIS_PROBE_SEC
 * seconds for Redis, 3 by default; src/cli/admin_backend.ts).
 *
 *   kazamap status [--json] [--api-url <url> --api-key <key>]
 *                                          Checks the status once and prints it (the same parts as the /healthz details: database and version,
 *                                          Redis, mail, api queues, tile-server, whether the first admin is pending). Exit code 0 when ok, 1 otherwise.
 *                                          Through the api, the latest result the api checked at its interval (GET /system/status)
 *   kazamap queue list [<queue> [--state <state>] [--limit <n>]] [--json]
 *                                          Counts of the api queues (ingest, data_export, generated_basemap, geocode_places). With a queue, its jobs
 *                                          (job id, kind, state, times, failure reason). The tile queues are in kazamap-tile queue
 *   kazamap queue clean <queue> (--failed | --completed | --waiting | --all | --active) [--yes]
 *                                          Removes jobs. Running jobs only with --active (imports and exports get a cancel signal first).
 *                                          Repeating jobs (gc, schedules) are not removed
 *   kazamap queue retry <queue> [<job id>] [--yes]
 *                                          Re-runs failed jobs
 *   kazamap redis info [--json]            Whether the api's Redis is reachable, its version, memory use and key counts per prefix (no values)
 *   kazamap redis flush --sessions [--yes] Deletes all sessions (signs everyone out). Other keys are not touched
 *   kazamap migrate [--su-user <name> --su-password <pw>]
 *                                          Upgrades the database. Runs the same thing as migrate.js in a child process
 *   kazamap first-admin status             Whether the first admin is pending (when it was created, when the admin setup right was last issued)
 *   kazamap first-admin cancel [--yes]     Clears the pending mark (lifts the lock that stops creating new OIDC and firebase users; afterwards
 *                                          it is back to the two steps of signing in as local-admin and "make administrator")
 *   kazamap first-admin reissue [--yes]    Creates a new setup right and prints the web UI URL /first-admin/setup#setup=... (replaces the
 *                                          previous mark; works even when an admin exists; while issued, no new OIDC or firebase users are created)
 *   kazamap raster-styles resend [--layer <uid>]... [--map <uid>]... [--yes]
 *                                          Rebuilds the raster tile styles of saved layers and maps and sends them to the tile-server
 *                                          (for existing layers and maps, or when an upgrade changed the conversion). The raster cache only
 *                                          re-renders those whose style changed. All when neither is given. The map's cache_buster is not bumped
 *   kazamap local-admin reset-password [--username <name>] [--yes]
 *                                          Regenerates the local-admin password and prints it once on stdout. Also removes two-factor
 *                                          authentication (TOTP, recovery codes). Disconnects that user's sessions, AI keys and MCP connections.
 *                                          --username defaults to admin
 *   kazamap user reset-password <email> [--yes]
 *                                          Prints a password reset link for a type: password user (same as "issue a reset link" on screen;
 *                                          an invitation link while invited). The current password works until the user sets a new one
 *   kazamap balus [--su-user <name> [--su-password <pw>]] [--confirm <system schema>]
 *                                          Step 1 of removing a bundled kazamap setup entirely (src/manager/balus.ts). Only with the bundled
 *                                          database and Redis. Pauses the api queues (Queue.pause), DROPs the api and tile schemas, FLUSHDBs
 *                                          the app and tile Redis dbs, and deletes everything in CONFIG_DIR. The tile-server config
 *                                          (tile_config_store) goes in step 2 (the tile-server gets no endpoint to delete it).
 *                                          Confirmed by typing the system schema name, not yes (--confirm when not a terminal; --yes is not accepted).
 *                                          Then points to step 2, docker compose down -v (with volumes). --su-user when the db.yaml user is not a superuser
 *   kazamap tile-token keygen              Creates and prints the key pair (Ed25519) for tile permissions of private layers in strict mode.
 *                                          The private key goes to the api's TILE_SIGN_KEY, the public key to the tile-server's TILE_VERIFY_KEYS.
 *                                          Reads and writes neither the database nor config. To rotate: add the new public key to the tile-server
 *                                          first (next to the old one), replace the api's private key, and remove the old one after permissions expire
 *
 * In development: npx tsx src/cli.ts ... (in api/). Commands that rewrite or delete print what they will do and ask for yes
 * (skipped with --yes; --yes is required when not a TTY).
 *
 * SECURITY (authentication): the reissue value only appears in the URL on stdout (never in logs or files; [AUTH_AUDIT] does not include it).
 * Cancelling and reissuing exist only in this CLI. When changing: do not add a screen or API endpoint for them.
 * SECURITY (authentication): the local-admin reset-password password and the user reset-password link go to stdout only
 * ([CLI_AUDIT] only has the uid and what was done). Passwords are never taken as arguments (only generated and printed, so they stay
 * out of the shell history).
 */

const USAGE = `Usage:
  kazamap status [--json]
  kazamap queue list [<queue> [--state <state>] [--limit <n>]] [--json]
  kazamap queue clean <queue> (--failed | --completed | --waiting | --all | --active) [--yes]
  kazamap queue retry <queue> [<job id>] [--yes]
  kazamap redis info [--json]
  kazamap redis flush --sessions [--yes]
  kazamap migrate [--su-user <name> --su-password <password>]
  kazamap first-admin status
  kazamap first-admin cancel [--yes]
  kazamap first-admin reissue [--yes]
  kazamap local-admin reset-password [--username <name>] [--yes]
  kazamap user reset-password <email> [--yes]
  kazamap raster-styles resend [--layer <uid>]... [--map <uid>]... [--yes]
  kazamap tile-token keygen
  kazamap balus [--su-user <name> [--su-password <password>]] [--confirm <system schema>]

status, queue and redis go through the api when Redis is not reachable from here (outside the api container):
  add --api-url <url of the api, e.g. https://map.example.com/api> --api-key <an admin's API key>,
  or set KAZAMAP_API_URL and KAZAMAP_API_KEY (keeps the key out of the shell history).
  It waits KAZAMAP_REDIS_PROBE_SEC seconds (default 3) for Redis before going through the api`

class UsageError extends Error {}

const fail = (message: string): never => { throw new UsageError(message) }

/** Before rewriting or deleting, prints what will happen and asks for yes (skipped with --yes; required when not a TTY; same as kazamap-tile) */
const confirm = async (message: string, yes: boolean | undefined): Promise<boolean> => {
    console.log(message)
    if (yes) { return true }
    if (!process.stdin.isTTY) { fail("add --yes when confirmation cannot be entered (not a TTY)") }
    const rl = createInterface({ input: process.stdin, output: process.stdout })
    try {
        return (await rl.question("Type yes to proceed: ")).trim() === "yes"
    } finally {
        rl.close()
    }
}

/** Records the operation (one line shaped like the api's [*_AUDIT]; no values or secrets) */
const audit = (fields: Record<string, unknown>) => { console.info("[CLI_AUDIT]", _.jsonStringify({ cli: "kazamap", ...fields })) }

const yesOption = { yes: { type: "boolean" } } as const

/** Nothing can be done without the database config (db.yaml), i.e. before setup */
const requireDb = () => {
    if (!DBValidConfig()) { fail("the DB is not configured yet (no db.yaml in CONFIG_DIR). Run the setup first") }
}

/** reissue is for oidc and firebase only (password uses POST /setup/user; with none everyone is an admin) */
const requireFirstAdminType = () => {
    const type = getAuthConfig().type
    if (!UsesFirstAdmin(type)) { fail(`auth.yaml type is ${type}; the first admin applies only to ${FIRST_ADMIN_AUTH_TYPES.join(" / ")}`) }
}

/** A time (pg returns Date). - when missing */
const iso = (v: string | Date | null): string => v ? new Date(v).toISOString() : "-"

const firstAdminStatus = async (args: string[]): Promise<number> => {
    parseArgs({ args, options: {}, strict: true, allowPositionals: false })
    requireDb()
    const type = getAuthConfig().type
    const row = await ReadFirstAdminClaim()
    const admins = await HasOtherAdmin()
    console.log(`auth type:      ${type}${UsesFirstAdmin(type) ? "" : " (the first admin does not apply)"}`)
    // With password, the same row marks the first user registration (create_user_setup in the done of POST /setup; used by
    // "Create administrator" on the sign-in screen of the browser that ran setup), so it is not reported as left over
    const note = !row || UsesFirstAdmin(type) ? ""
        : type === "password" ? " (the first user registration of the setup browser; the sign-in screen there shows \"Create administrator\")"
            : " (left over; has no effect with this auth type)"
    console.log(`waiting:        ${row ? clc.yellow("yes") : "no"}${note}`)
    if (row) {
        console.log(`  created at:   ${iso(row.created_at)}`)
        if (UsesFirstAdmin(type)) { console.log(`  ticket at:    ${iso(row.ticket_at)} (last Admin ticket issued by the setup browser)`) }
        if (UsesFirstAdmin(type)) { console.log(`  ${clc.yellow("new OIDC / firebase users are not created while waiting (lock)")}`) }
    }
    console.log(`other admins:   ${admins ? "yes" : "no"} (besides local-admin)`)
    return 0
}

const firstAdminCancel = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: yesOption, strict: true, allowPositionals: false })
    requireDb()
    if (!await ReadFirstAdminClaim()) {
        console.log("not waiting for the first admin; nothing to cancel")
        return 0
    }
    const message = [
        "Cancelling the first admin claim:",
        "  - the setup right and the Admin ticket in the browser can no longer create an admin",
        "  - the lock is released: new OIDC / firebase users are created as \"user\" again",
        "  - to make an admin afterwards, sign in as local-admin and use \"Make admin\" (or run kazamap first-admin reissue)",
    ].join("\n")
    if (!await confirm(message, values.yes)) {
        console.log("cancelled")
        return 1
    }
    const deleted = await CancelFirstAdmin()
    audit({ command: "first-admin cancel", deleted })
    console.log(clc.green("[first-admin]"), deleted ? "cancelled" : "already gone (used or cancelled meanwhile)")
    return 0
}

const firstAdminReissue = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: yesOption, strict: true, allowPositionals: false })
    requireDb()
    requireFirstAdminType()
    const existing = await ReadFirstAdminClaim()
    const admins = await HasOtherAdmin()
    const message = [
        "Issuing a new first admin setup right:",
        existing ? "  - the current one is replaced (its setup right and Admin ticket can no longer be used)" : null,
        admins ? "  - admins already exist (besides local-admin); the one who signs in with this URL also becomes an admin" : null,
        `  - ${clc.yellow("until it is used (or cancelled), new OIDC / firebase users are not created (lock)")}`,
        "  - open the URL in the browser that should become the first admin, then sign in there",
    ].filter(Boolean).join("\n")
    if (!await confirm(message, values.yes)) {
        console.log("cancelled")
        return 1
    }
    const setup = await IssueFirstAdminSetup("cli")
    audit({ command: "first-admin reissue", replaced: !!existing })
    console.log(clc.green("[first-admin]"), "open this URL in the browser (shown only once; it is not logged):")
    console.log(FirstAdminSetupUrl(setup))
    return 0
}

// ---- status (runs the same parts as the /healthz details once, on the spot) ----

const pad = (s: string, n: number) => s.length >= n ? `${s} ` : s + " ".repeat(n - s.length)

const checkLine = (label: string, r: CheckResult | null, note = "") => {
    const head = pad(`${label}:`, 16)
    if (!r) { return `${head}-${note}` }
    return r.ok ? `${head}${clc.green("ok")} ${r.latency_ms ?? "-"} ms${note}` : `${head}${clc.red("ng")} ${r.error ?? ""}${note}`
}

/** One line of counts per queue (status, queue list) */
const describeQueueCounts = (queues: Record<string, QueueReport>): string[] => Object.entries(queues).map(([name, q]) => {
    const oldest = q.oldest_waiting_sec === null ? "" : `, oldest waiting ${q.oldest_waiting_sec} s${q.stalled ? clc.yellow(" (stalled)") : ""}`
    return `  ${pad(name, 20)}waiting ${q.waiting}, active ${q.active}, delayed ${q.delayed}, prioritized ${q.prioritized}, paused ${q.paused}, failed ${q.failed}, completed ${q.completed}${oldest}`
})

/** Output (in English, same order as kazamap-tile status) */
const describeStatus = (r: StatusReport, extra: { auth: string | null, firstAdminWaiting: boolean | null }): string[] => {
    const color = r.status === "ok" ? clc.green : r.status === "down" ? clc.red : clc.yellow
    const lines = [
        `${pad("status:", 16)}${color(r.status)} (checked at ${r.checked_at ?? "-"})`,
        `${pad("build:", 16)}${process.env.KAZAMAP_BUILD_ID || "-"}`,
    ]
    const v = r.db?.version
    lines.push(checkLine("db", r.db, r.db ? (v ? `, version ${v.status} (db ${v.db ?? "-"}, api ${v.api ?? "-"})` : "") : " (no db.yaml; setup not done)"))
    lines.push(checkLine("redis", r.redis, r.redis ? "" : " (no redis.yaml)"))
    lines.push(checkLine("mail", r.mail, r.mail ? " (connect only; nothing is sent)" : " (no mail in app.yaml)"))
    const t = r.tile_server
    lines.push(checkLine("tile-server", t, t ? (t.ok ? `, status ${t.status ?? "-"}` : t.http_status ? ` (HTTP ${t.http_status})` : "") : " (no TILE_SERVER_INTERNAL_URL)"))
    if (t?.ok) { lines.push(`${pad("", 16)}details: kazamap-tile status (in the tile-server container)`) }
    lines.push(`${pad("auth:", 16)}${extra.auth ?? "-"}${extra.firstAdminWaiting ? `, ${clc.yellow("waiting for the first admin")} (kazamap first-admin status)` : ""}`)
    if (r.queues) {
        lines.push("queues:", ...describeQueueCounts(r.queues))
    } else {
        lines.push(`queues:         - (${r.redis ? "could not read" : "no redis.yaml"})`)
    }
    if (!_.isEmpty(r.problems)) {
        lines.push("problems:")
        for (const p of r.problems) { lines.push(`  - ${p}`) }
    }
    return lines
}

/**
 * kazamap status [--json]: checks the status once and prints it. Exit code 0 when ok, 1 otherwise (usable from monitoring scripts).
 * With an api URL and key and Redis unreachable, the api's latest result (auth and the first admin are not in that endpoint, so not shown)
 */
const status = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: { json: { type: "boolean" }, ...API_OPTIONS }, strict: true, allowPositionals: false })
    const backend = await SelectBackend(ApiTargetOf(values), { requireReach: false })
    try {
        const report = await backend.status()
        const direct = backend.via === "direct"
        const auth = direct && DBValidConfig() ? await Promise.resolve().then(() => getAuthConfig().type).catch(() => null) : null
        const firstAdminWaiting = direct && report.db?.ok && auth && UsesFirstAdmin(auth) ? await ReadFirstAdminClaim().then(row => !!row, () => null) : null
        if (values.json) {
            console.log(JSON.stringify({ ...report, auth, first_admin_waiting: firstAdminWaiting }, null, 2))
        } else {
            console.log(describeStatus(report, { auth, firstAdminWaiting }).join("\n"))
        }
        return report.status === "ok" ? 0 : 1
    } finally {
        await backend.close()
    }
}

// ---- queue, redis (SelectBackend decides direct or through the api) ----

/** Picks the route for queue and redis, and closes it when done */
const withBackend = async (values: { "api-url"?: string, "api-key"?: string }, f: (b: AdminBackend) => Promise<number>): Promise<number> => {
    const backend = await SelectBackend(ApiTargetOf(values), { requireReach: true })
    try {
        return await f(backend)
    } finally {
        await backend.close()
    }
}

const queueList = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args, options: { ...API_OPTIONS, json: { type: "boolean" }, state: { type: "string" }, limit: { type: "string" } }, strict: true, allowPositionals: true,
    })
    if (positionals.length > 1) { fail(`unknown arguments: ${positionals.slice(1).join(" ")}`) }
    const [name] = positionals
    if (!name && (values.state !== undefined || values.limit !== undefined)) { fail("--state and --limit require a queue name") }
    if (values.state !== undefined && !(QUEUE_LIST_STATES as readonly string[]).includes(values.state)) { fail(`--state must be one of ${QUEUE_LIST_STATES.join(" | ")}`) }
    const limit = values.limit === undefined ? undefined : _.toNumber(values.limit)
    if (limit !== undefined && (!limit || limit < 1 || !Number.isInteger(limit))) { fail("--limit must be an integer of 1 or more") }
    return withBackend(values, async backend => {
        if (!name) {
            const counts = await backend.queueCounts()
            if (values.json) { console.log(JSON.stringify({ queues: counts }, null, 2)) }
            else { console.log(counts ? describeQueueCounts(counts).join("\n") : clc.yellow("cannot read the queues (Redis did not answer)")) }
            return counts ? 0 : 1
        }
        const r = await backend.listJobs(name, { state: values.state, limit: limit ?? 50 })
        if (values.json) {
            console.log(JSON.stringify(r, null, 2))
            return 0
        }
        if (_.isEmpty(r.jobs)) { console.log(clc.yellow("no jobs")) }
        for (const j of r.jobs) {
            console.log(`${pad(j.id, 40)} ${pad(j.state, 12)} ${pad(j.name, 14)} ${j.created_at ?? "-"} attempts ${j.attempts}${j.failed_reason ? `  ${j.failed_reason}` : ""}`)
        }
        if (r.limited) { console.log(clc.yellow(`(up to ${limit ?? 50} jobs; raise with --limit)`)) }
        return 0
    })
}

/** Note added to the clean confirmation (what will happen) */
const CLEAN_NOTES: Record<string, string> = {
    active: "\nRunning imports and data exports are cancelled first (the same signal as the UI's cancel; they stop within seconds and are marked as canceled)."
        + "\nOther running jobs are not stopped (they run to the end; only their completion record is lost). The api running them logs 'Missing key for job … moveToFinished' as an error (because the job is gone; nothing to do).",
    waiting: "\nRemoved waiting jobs do not run. Imports whose job is gone are marked as failed by the api's cleanup.",
    all: "\nRemoved waiting jobs do not run. Imports whose job is gone are marked as failed by the api's cleanup.",
}

const queueClean = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({
        args,
        options: { ...API_OPTIONS, ...yesOption, failed: { type: "boolean" }, completed: { type: "boolean" }, waiting: { type: "boolean" }, all: { type: "boolean" }, active: { type: "boolean" } },
        strict: true, allowPositionals: true,
    })
    if (positionals.length !== 1) { fail("specify exactly one queue name") }
    const [name] = positionals
    const kinds = QUEUE_CLEAN_KINDS.filter(k => values[k])
    if (kinds.length !== 1) { fail("specify exactly one of: --failed | --completed | --waiting | --all | --active (active jobs are removed only with --active)") }
    const kind = kinds[0]
    return withBackend(values, async backend => {
        const plan = await backend.clean(name, kind, true)
        if (!plan.matched) {
            console.log(clc.yellow("no jobs to remove"))
            return 0
        }
        const head = `Removing ${plan.matched} jobs in queue ${name} (${plan.states.join(", ")}).${kind === "active" ? "" : " Active jobs are not removed."} Recurring jobs (cleanup, schedules) are kept.`
        if (!await confirm(`${head}${CLEAN_NOTES[kind] ?? ""}`, values.yes)) {
            console.log("cancelled")
            return 1
        }
        const r = await backend.clean(name, kind, false)
        audit({ command: "queue clean", via: backend.via, queue: name, kind, matched: r.matched, removed: r.removed, failed: r.failed.length, ...(kind === "active" ? { cancel_sent: r.cancel_sent } : {}) })
        if (r.cancel_sent) { console.log(clc.green("[Queue]"), `sent cancel to ${r.cancel_sent} running imports / data exports`) }
        if (r.failed.length) { console.log(clc.yellow("[Queue]"), `could not remove (became active or gone meanwhile): ${r.failed.join(", ")}`) }
        console.log(clc.green("[Queue]"), `removed ${r.removed} jobs`)
        return r.failed.length ? 1 : 0
    })
}

const queueRetry = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: { ...API_OPTIONS, ...yesOption }, strict: true, allowPositionals: true })
    if (positionals.length < 1 || positionals.length > 2) { fail("specify a queue name (and optionally a single job id)") }
    const [name, jobId] = positionals
    return withBackend(values, async backend => {
        const plan = await backend.retry(name, jobId ?? null, true)
        if (!plan.matched) {
            console.log(clc.yellow("no failed jobs to retry"))
            return 0
        }
        if (!await confirm(`Retrying ${plan.matched} failed jobs in queue ${name}.`, values.yes)) {
            console.log("cancelled")
            return 1
        }
        const r = await backend.retry(name, jobId ?? null, false)
        audit({ command: "queue retry", via: backend.via, queue: name, job_id: jobId ?? null, matched: r.matched, retried: r.retried, failed: r.failed.length })
        if (r.failed.length) { console.log(clc.yellow("[Queue]"), `could not retry: ${r.failed.join(", ")}`) }
        console.log(clc.green("[Queue]"), `retried ${r.retried} jobs`)
        return r.failed.length ? 1 : 0
    })
}

/** Formats a byte count for reading (up to MiB) */
const bytes = (n: number | null): string => n === null ? "-" : n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${n} B`

const redisInfo = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: { ...API_OPTIONS, json: { type: "boolean" } }, strict: true, allowPositionals: false })
    return withBackend(values, async backend => {
        const r = await backend.redisInfo()
        if (values.json) {
            console.log(JSON.stringify(r, null, 2))
            return r.ok ? 0 : 1
        }
        if (!r.ok) {
            console.log(`${pad("redis:", 16)}${clc.red("ng")} ${r.error ?? ""}`)
            return 1
        }
        console.log(`${pad("redis:", 16)}${clc.green("ok")} ${r.latency_ms ?? "-"} ms, version ${r.version ?? "-"}`)
        console.log(`${pad("memory:", 16)}${bytes(r.used_memory_bytes)} used${r.maxmemory_bytes ? `, max ${bytes(r.maxmemory_bytes)}` : " (no maxmemory)"}`)
        console.log(`${pad("keys:", 16)}${r.db_keys ?? "-"} in the db${r.prefix ? ` (REDIS_PREFIX ${r.prefix}: ${r.scanned}${r.truncated ? "+" : ""})` : ""}`)
        console.log("by prefix:")
        for (const p of r.prefixes) { console.log(`  ${pad(p.prefix, 36)}${p.keys}`) }
        if (r.truncated) { console.log(clc.yellow(`(counted the first ${r.scanned} keys only)`)) }
        return 0
    })
}

const redisFlush = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: { ...API_OPTIONS, ...yesOption, sessions: { type: "boolean" } }, strict: true, allowPositionals: false })
    if (!values.sessions) { fail("specify what to flush: --sessions (other keys are never flushed by this command)") }
    return withBackend(values, async backend => {
        const plan = await backend.flushSessions(true)
        const message = [
            `Removing all sessions (${plan.sessions} now):`,
            "  - everyone is signed out, including you if you are signed in; sign-ins in progress must start over",
            "  - API keys and AI connections (MCP) keep working; other keys in Redis (queues, caches) are not touched",
        ].join("\n")
        if (!await confirm(message, values.yes)) {
            console.log("cancelled")
            return 1
        }
        const r = await backend.flushSessions(false)
        audit({ command: "redis flush --sessions", via: backend.via, sessions: r.sessions, removed_keys: r.removed_keys })
        console.log(clc.green("[redis]"), `removed ${r.sessions} sessions (${r.removed_keys} keys)`)
        return 0
    })
}

// ---- migrate (only calls the same thing as migrate.js) ----

/**
 * kazamap migrate [--su-user <name> --su-password <pw>]: runs migrate.js (src/migrate.ts in development) in a child process,
 * passing the arguments as they are and returning its exit code. The entrypoint, docs and the 503 screen keep using node migrate.js ...
 */
const migrate = async (args: string[]): Promise<number> => {
    const self = process.argv[1] ?? ""
    const target = path.join(path.dirname(self), self.endsWith(".ts") ? "migrate.ts" : "migrate.js")
    if (!existsSync(target)) { fail(`migrate not found next to the CLI: ${target}`) }
    // Values are not recorded (some setups pass --su-password); only whether it was given
    audit({ command: "migrate", su_user: args.includes("--su-user") || args.some(a => a.startsWith("--su-user=")) })
    // Inherit execArgv (--disallow-code-generation-from-strings, the tsx loader in development)
    const child = spawn(process.execPath, [...process.execArgv, target, ...args], { stdio: "inherit" })
    return new Promise<number>((resolve, reject) => {
        child.on("error", reject)
        child.on("exit", (code, signal) => resolve(code ?? (signal ? 1 : 0)))
    })
}

const localAdminResetPassword = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: { ...yesOption, username: { type: "string" } }, strict: true, allowPositionals: false })
    requireDb()
    const username = _.trim(values.username) || LOCAL_ADMIN_USERNAME
    const found = await FindLocalAdmin(username)
    if (!found) {
        fail(`no local-admin "${username}". The api creates one at startup when there is none (restart it and read the log)`)
    }
    const message = [
        `Resetting the password of the local-admin "${username}":`,
        "  - a new password is generated and shown here only once (it is not logged or saved to a file)",
        found!.mfa_enabled ? `  - ${clc.yellow("two-factor authentication is turned off (the authenticator and the recovery codes stop working)")}` : null,
        "  - the old password stops working; all its sessions are signed out and its AI connections (MCP) are disconnected",
    ].filter(Boolean).join("\n")
    if (!await confirm(message, values.yes)) {
        console.log("cancelled")
        return 1
    }
    const result = await ResetLocalAdminPassword(username)
    if (!result) { fail(`the local-admin "${username}" was removed meanwhile`) }
    audit({ command: "local-admin reset-password", uid: result!.uid, mfa_removed: result!.mfa_removed })
    console.log(clc.green("[local-admin]"), `new password for "${username}" (shown only once; it is not logged):`)
    console.log(result!.password)
    if (result!.mfa_removed) { console.log("two-factor authentication was turned off; turn it on again from the account menu after signing in") }
    if (result!.cleanup_error) {
        console.log(clc.yellow(`[local-admin] the password was changed, but signing out the old sessions failed: ${result!.cleanup_error}`))
    }
    if (existsSync(path.resolve(process.env.CONFIG_DIR ?? ".", CREDENTIALS_FILE_NAME))) {
        console.log(`${CREDENTIALS_FILE_NAME} in CONFIG_DIR holds the first password, which no longer works; delete it`)
    }
    return result!.cleanup_error ? 1 : 0
}

const userResetPassword = async (args: string[]): Promise<number> => {
    const { values, positionals } = parseArgs({ args, options: yesOption, strict: true, allowPositionals: true })
    if (positionals.length !== 1) { fail("give the email address of one user") }
    requireDb()
    const type = getAuthConfig().type
    if (type !== "password") { fail(`auth.yaml type is ${type}; password reset links apply only to type password (other types change the password at the IdP)`) }
    if (!RedisValidConfig()) { fail("Redis is not configured (no redis.yaml in CONFIG_DIR); the links are kept in Redis") }
    const user = await LoadPasswordUser("subject", positionals[0])
    if (!user) { fail("no password user with that email address") }
    const disabled = await First<{ disabled: boolean }>(`SELECT disabled_at IS NOT NULL AS disabled FROM $T{users_live} WHERE uid = $1`, [user!.uid])
    const message = [
        user!.invited ? "Issuing an invitation link (the user has not set a password yet; valid for 7 days):" : "Issuing a password reset link (valid for 30 minutes):",
        "  - the link is shown here only once (it is not logged); pass it to the user by another channel",
        "  - an earlier link for this user stops working",
        user!.invited ? null : "  - the current password keeps working until the user sets a new one with the link",
        disabled?.disabled ? `  - ${clc.yellow("this user is disabled; they cannot sign in until an admin enables them again")}` : null,
    ].filter(Boolean).join("\n")
    if (!await confirm(message, values.yes)) {
        console.log("cancelled")
        return 1
    }
    const result = await IssuePasswordLink(user!.uid, false)
    if (typeof result === "string") { fail(`could not issue the link: ${result}`) }
    // send: false, so there is a url (the shape for a sent mail does not come back)
    const link = result as Extract<typeof result, { sent: false }>
    audit({ command: "user reset-password", uid: user!.uid, purpose: user!.invited ? "invite" : "reset" })
    console.log(clc.green("[user]"), `open this URL to set the password (expires ${link.expires_at}; shown only once):`)
    console.log(link.url)
    return 0
}

const rasterStylesResend = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({ args, options: { ...yesOption, layer: { type: "string", multiple: true }, map: { type: "string", multiple: true } }, strict: true })
    requireDb()
    if (!_.trim(process.env.TILE_SERVER_INTERNAL_URL) || !TileServerApiKey()) {
        fail("TILE_SERVER_INTERNAL_URL and TILE_SERVER_API_KEY are needed to reach the tile-server")
    }
    const uids = values.layer?.map(u => u.trim()).filter(Boolean) ?? []
    const mapUids = values.map?.map(u => u.trim()).filter(Boolean) ?? []
    const target = uids.length || mapUids.length
        ? [uids.length ? `${uids.length} layer(s)` : null, mapUids.length ? `${mapUids.length} map(s)` : null].filter(Boolean).join(" and ")
        : "all saved layers and maps"
    if (!await confirm(`Rebuild the raster tile style of ${target} and send it to the tile-server.`, values.yes)) { return 1 }
    const result = await ResendRasterStyles({ uids, mapUids })
    audit({
        command: "raster-styles resend", layers: uids.length || mapUids.length ? uids : "all", maps: uids.length || mapUids.length ? mapUids : "all",
        sent: result.sent, failed: result.failed.length, maps_sent: result.maps.sent, maps_failed: result.maps.failed.length,
    })
    console.log(`sent: ${result.sent} layer(s), ${result.maps.sent} map(s)`)
    if (result.failed.length) { console.log(`failed: ${result.failed.join(", ")}`) }
    if (result.maps.failed.length) { console.log(`failed maps: ${result.maps.failed.join(", ")}`) }
    const missing = [...result.missing, ...result.maps.missing]
    if (missing.length) { console.log(`not found: ${missing.join(", ")}`) }
    // Those still building zoom simplification levels were sent without them. The api resends once built (on save and startup), or run again
    if (result.pending.length) { console.log(`overview still building (sent without it; run again when it is built): ${result.pending.join(", ")}`) }
    return result.failed.length || result.maps.failed.length || missing.length ? 1 : 0
}

/** SECURITY (keys): prints the key pair to stdout only (never to logs or files; [CLI_AUDIT] only gets the kid) */
const tileTokenKeygen = async (args: string[]): Promise<number> => {
    parseArgs({ args, options: {}, strict: true, allowPositionals: false })
    const { signKey, verifyKey, kid } = GenerateTileTokenKeyPair()
    audit({ command: "tile-token keygen", kid })
    console.log(clc.green("[tile-token]"), `new Ed25519 key pair (kid ${kid}). Shown only once; it is not logged.`)
    console.log("")
    console.log("# api (secret; keep it only on api)")
    console.log(`TILE_SIGN_KEY=${signKey}`)
    console.log("")
    console.log("# tile-server (public). When rotating, list the new key first and keep the old one until the old tokens expire:")
    console.log("#   TILE_VERIFY_KEYS=<new>,<old>")
    console.log(`TILE_VERIFY_KEYS=${verifyKey}`)
    return 0
}

// ---- balus (step 1 of removing a bundled setup entirely; step 2 is docker compose down -v on the host) ----

/** Volumes removed in step 2 (stack/docker-compose.yaml and tile-server/docker-compose.yaml; valkey uses an unnamed volume) */
const BALUS_VOLUMES = [
    "db_store (the bundled DB: every table, including the data you imported)",
    "raster_store (imported rasters)",
    "config_store, key_store, tile_config_store, tile_key_store (settings and their encryption keys)",
    "ingest_temp, import_reports, font_store, tile_pmtiles_store",
]

const balus = async (args: string[]): Promise<number> => {
    const { values } = parseArgs({
        args, strict: true, allowPositionals: false,
        options: { "su-user": { type: "string" }, "su-password": { type: "string" }, confirm: { type: "string" } },
    })
    if (values["su-password"] !== undefined && !values["su-user"]) { fail("--su-password needs --su-user") }
    const plan = await PlanBalus()
    const suUser = _.trim(values["su-user"])
    let client
    try {
        client = await OpenBalusDb(suUser ? { user: suUser, password: SuPassword(values["su-password"]) } : null)
    } catch (e) {
        if (e instanceof BalusError && e.reason === "not_superuser") {
            const admin = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL ?? "")?.user
            throw new BalusError(e.reason, `${e.message}${admin ? ` (the bundled DB's admin user is ${admin})` : ""}`)
        }
        throw e
    }
    try {
        const counts = await CountSchemaObjects(client, BalusSchemas(plan))
        const tileLine = plan.tile.otherDb
            ? "  - the tile-server: left as it is (it uses another DB)"
            : plan.tile.reachable
                ? null
                : clc.yellow(`  - the tile-server was not reached (${plan.tile.error}); its schema names are the ones the api remembers`)
        const message = [
            clc.red("balus removes this kazamap (the bundled setup). This cannot be undone."),
            "",
            "Step 1 (now, in this container):",
            "  - pause the api's job queues (running jobs are not stopped)",
            `  - drop schemas in the bundled DB (${plan.db.host}:${plan.db.port}/${plan.db.database}) with CASCADE (objects of yours that depend on them go too):`,
            ...counts.map(c => `      ${c.schema}: ${c.exists ? `${c.relations} ${c.relations === 1 ? "table or view" : "tables and views"}` : "not there"}`),
            ...(tileLine ? [tileLine] : []),
            `  - flush the bundled Redis: ${plan.redis.app.host}:${plan.redis.app.port} db ${plan.redis.app.db}${plan.redis.tile ? `, ${plan.redis.tile.host}:${plan.redis.tile.port} db ${plan.redis.tile.db}` : ""} (everyone is signed out; queued jobs are gone)`,
            `  - delete everything in CONFIG_DIR (${plan.configDir}): ${plan.configEntries.length ? plan.configEntries.join(", ") : "(empty)"}`,
            "Step 2 (afterwards, on the host): docker compose down -v removes the volumes (the tile-server's settings are in tile_config_store):",
            ...BALUS_VOLUMES.map(v => `      ${v}`),
            "Left as they are: the output destinations outside (S3, directories; what you published)" + (plan.destinations === null
                ? " (could not read their names from the tile-server)"
                : plan.destinations.length ? `: ${plan.destinations.map(d => `${d.name} (${d.type})`).join(", ")}` : ": none registered"),
        ].join("\n")
        console.log(message)
        if (values.confirm !== undefined) {
            if (values.confirm !== plan.apiSchema) { throw new BalusError("confirm_mismatch", `--confirm must be the system schema name (${plan.apiSchema}). Nothing was changed`) }
        } else {
            if (!process.stdin.isTTY) { throw new BalusError("no_tty", `add --confirm ${plan.apiSchema} when the name cannot be typed (not a TTY). Nothing was changed`) }
            const rl = createInterface({ input: process.stdin, output: process.stdout })
            try {
                if ((await rl.question(`Type the system schema name (${plan.apiSchema}) to proceed: `)).trim() !== plan.apiSchema) {
                    console.log("cancelled")
                    return 1
                }
            } finally {
                rl.close()
            }
        }
        const results = await RunBalus(plan, client)
        audit({ command: "balus", schemas: BalusSchemas(plan), su_user: !!suUser, results: results.map(r => ({ step: r.step, ok: r.ok })) })
        for (const r of results) {
            console.log(r.ok ? clc.green(`[balus] ${r.step}`) : clc.yellow(`[balus] ${r.step}`), r.detail)
        }
        if (!results.find(r => r.step === "db")?.ok) {
            console.log("Nothing else was changed. If the api or the tile-server holds the tables, stop the tile-server (docker compose stop tile) and run balus again")
            return 1
        }
        console.log("")
        console.log("Step 1 is done. The running api and tile-server still hold the old settings in memory. Next, on the host, in the directory of docker-compose.yaml:")
        console.log("  docker compose down -v")
        console.log("(Without step 2, restarting them shows the setup again, with the data in other schemas, the DB roles and the volumes left.\n The bundled DB's admin password is then the one saved at the first setup, not the initial one: enter it on the setup screen.)")
        return results.every(r => r.ok) ? 0 : 1
    } finally {
        await client.end().catch(() => undefined)
    }
}

const run = async (argv: string[]): Promise<number> => {
    const [command, sub, ...rest] = argv
    if (command === "status") { return status([sub, ...rest].filter((a): a is string => a !== undefined)) }
    if (command === "queue" && sub === "list") { return queueList(rest) }
    if (command === "queue" && sub === "clean") { return queueClean(rest) }
    if (command === "queue" && sub === "retry") { return queueRetry(rest) }
    if (command === "redis" && sub === "info") { return redisInfo(rest) }
    if (command === "redis" && sub === "flush") { return redisFlush(rest) }
    if (command === "migrate") { return migrate([sub, ...rest].filter((a): a is string => a !== undefined)) }
    if (command === "first-admin" && sub === "status") { return firstAdminStatus(rest) }
    if (command === "first-admin" && sub === "cancel") { return firstAdminCancel(rest) }
    if (command === "first-admin" && sub === "reissue") { return firstAdminReissue(rest) }
    if (command === "local-admin" && sub === "reset-password") { return localAdminResetPassword(rest) }
    if (command === "user" && sub === "reset-password") { return userResetPassword(rest) }
    if (command === "raster-styles" && sub === "resend") { return rasterStylesResend(rest) }
    if (command === "tile-token" && sub === "keygen") { return tileTokenKeygen(rest) }
    if (command === "balus") { return balus([sub, ...rest].filter((a): a is string => a !== undefined)) }
    if (["help", "--help", "-h", undefined].includes(command)) {
        console.log(USAGE)
        return command === undefined ? 1 : 0
    }
    return fail(`unknown command: ${argv.join(" ")}`)
}

const main = async (): Promise<void> => {
    let code = 1
    try {
        code = await run(process.argv.slice(2))
    } catch (e) {
        if (e instanceof UsageError || (e as { code?: string })?.code?.startsWith("ERR_PARSE_ARGS") || (e instanceof ServerAdminError && e.reason === "usage")) {
            console.error(clc.red("[kazamap]"), (e as Error).message)
            console.error(USAGE)
        } else if (e instanceof ServerAdminError || e instanceof BalusError) {
            // The same one line whether direct or through the api (unreachable, unknown_queue, the api's 401, ...)
            console.error(clc.red("[kazamap]"), e.message)
        } else {
            console.error(clc.red("[kazamap] failed"), e)
        }
        code = 1
    }
    await _.swallow(() => DBClose())
    await _.swallow(() => RedisClose())
    process.exit(code)
}

void main()
