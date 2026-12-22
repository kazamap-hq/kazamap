// Shared parts of the golden tests (tables_scan.ts, tables_rows.ts).
//
// The connection targets can be changed with environment variables
//   GOLDEN_SUPERUSER_URL  the superuser that creates the verification roles and schemas (default postgres://kazamap:kazamap_init@localhost:5433/kazamap_golden)
//   GOLDEN_APP_PASSWORD   password of the kazamap_app role created for verification (default kazamap_app_golden)
// Both can be written in api/.env (not in git; read before SUPERUSER_URL is decided by dotenv/config below)
//
// Goldens in the same working tree run one at a time (.golden.lock). Even with DBs split by GOLDEN_SUPERUSER_URL, roles (cluster-wide),
// the import queue's Redis (GOLDEN_REDIS_URL) and shared/plugins.gen.ts are shared, and running concurrently with other sessions made them fight over jobs and fail.
// Importing this file takes the lock (if it is held, print the owner and wait); when finished, append one result line to .golden.runs.jsonl and release it.
// A waiter whose owner started after its own last save knows that result already includes its changes (same working tree). GOLDEN_NO_LOCK=1 disables the lock

import "dotenv/config"
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { hostname, tmpdir } from "node:os"
import path from "node:path"
import { Writable } from "node:stream"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import { PLUGIN_MODULES } from "kazamap-shared/plugins.gen"

export const SUPERUSER_URL = process.env.GOLDEN_SUPERUSER_URL ?? "postgres://kazamap:kazamap_init@localhost:5433/kazamap_golden"
export const APP_PASSWORD = process.env.GOLDEN_APP_PASSWORD ?? "kazamap_app_golden"
export const SYSTEM_SCHEMA = "kazamap"
export const TEST_USER_UID = "GOLD-TEST-USER-0001"

// ------------------------------------------------------------------ Lock so that goldens run one at a time

const GOLDEN_DIR = path.dirname(fileURLToPath(import.meta.url))
const LOCK_PATH = path.join(GOLDEN_DIR, ".golden.lock")
const RUNS_PATH = path.join(GOLDEN_DIR, ".golden.runs.jsonl")
/** A lock from another host (docker exec inside a container, etc.) cannot be checked by pid, so older than this is treated as stale */
const FOREIGN_LOCK_STALE_MS = 2 * 60 * 60 * 1000
/** How often to print the owner while waiting */
const WAIT_REPORT_MS = 30 * 1000

interface GoldenLock {
    pid: number
    host: string
    name: string
    /** Process start (when the file began loading; if later than my own last save, that result includes my changes) */
    started_at: string
    /** When the lock was taken (later than started_at by the time waited) */
    locked_at: string
    /** What it ran with (a different setup means a different result): DB, import queue, region pack */
    db: string
    redis: string
    packs: string[]
}

const runInfo = (): GoldenLock => {
    const su = new URL(SUPERUSER_URL)
    return {
        pid: process.pid,
        host: hostname(),
        name: path.basename(process.argv[1] ?? "?"),
        started_at: new Date(performance.timeOrigin).toISOString(),
        locked_at: "",
        db: `${su.hostname}:${su.port || 5432}${su.pathname}`,
        redis: process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15",
        packs: PLUGIN_MODULES.map(m => m.manifest.id),
    }
}

const isAlive = (pid: number) => {
    try {
        process.kill(pid, 0)
        return true
    } catch (e) {
        // EPERM means another user's process (still alive)
        return (e as NodeJS.ErrnoException).code === "EPERM"
    }
}

/** Whether the lock has no owner (same host: by pid; another host: by age). An unreadable or broken one may be half-written, so it is not removed yet */
const isStale = (lock: GoldenLock | null) => {
    if (!lock) { return false }
    if (lock.host !== hostname()) { return Date.now() - Date.parse(lock.locked_at || lock.started_at) > FOREIGN_LOCK_STALE_MS }
    return !isAlive(lock.pid)
}

const readLock = (): GoldenLock | null => {
    try {
        return JSON.parse(readFileSync(LOCK_PATH, "utf-8")) as GoldenLock
    } catch {
        return null
    }
}

/** The result of compareGolden (the worst one). Written to .golden.runs.jsonl when finished */
let goldenOutcome: "ok" | "written" | "mismatch" | null = null

const acquireLock = async () => {
    const me = runInfo()
    let lastReport = 0
    for (;;) {
        try {
            const fd = openSync(LOCK_PATH, "wx")
            me.locked_at = new Date().toISOString()
            writeFileSync(fd, JSON.stringify(me, null, 2) + "\n")
            closeSync(fd)
            break
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== "EEXIST") { throw e }
        }
        const holder = readLock()
        if (isStale(holder)) {
            console.warn("[GOLDEN]", `removing a stale lock: ${holder!.name} (pid ${holder!.pid} on ${holder!.host}, started ${holder!.started_at})`)
            // Re-read just before removing (if another waiter removed it first and took it again, do not delete that new lock)
            const again = readLock()
            if (again?.pid === holder!.pid && again?.started_at === holder!.started_at) {
                try { unlinkSync(LOCK_PATH) } catch { /* Another waiter removed it first */ }
            }
            continue
        }
        if (Date.now() - lastReport >= WAIT_REPORT_MS) {
            lastReport = Date.now()
            const since = holder ? `${Math.round((Date.now() - Date.parse(holder.locked_at || holder.started_at)) / 1000)} s ago` : ""
            console.info("[GOLDEN]", `waiting for ${LOCK_PATH}: ${holder ? `${holder.name} (pid ${holder.pid}, locked ${since}, ${holder.db}, packs ${holder.packs.join(",") || "none"})` : "(being written)"}`)
        }
        await new Promise(res => setTimeout(res, 1000))
    }
    process.on("exit", code => {
        try {
            appendFileSync(RUNS_PATH, JSON.stringify({
                ...me, finished_at: new Date().toISOString(), exit_code: code,
                result: code !== 0 ? (goldenOutcome === "mismatch" ? "mismatch" : "failed") : goldenOutcome ?? "ok",
            }) + "\n")
        } catch { /* Even if it cannot be recorded, release the lock */ }
        // Release only my own lock (do not delete someone else's after mine was judged stale and taken)
        if (readLock()?.pid === me.pid && readLock()?.host === me.host) {
            try { unlinkSync(LOCK_PATH) } catch { /* Already gone */ }
        }
    })
    // Run exit handlers on Ctrl-C and kill too (SIGKILL does not, so a waiter judges it stale by pid)
    for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
        process.once(signal, () => process.exit(code))
    }
}

if (process.env.GOLDEN_NO_LOCK !== "1") { await acquireLock() }

/**
 * Creates the api's settings (CONFIG_DIR) in a temp directory. Call it before importing any api module
 * (the db helper reads CONFIG_DIR on first access)
 */
export const setupConfig = (app: Record<string, unknown>, db: Record<string, unknown> = {}) => {
    const su = new URL(SUPERUSER_URL)
    const configDir = mkdtempSync(path.join(tmpdir(), "kazamap-golden-"))
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({
        host: su.hostname,
        port: Number(su.port || 5432),
        user: "kazamap_app",
        password: APP_PASSWORD,
        database: su.pathname.slice(1),
        system_schema: SYSTEM_SCHEMA,
        system_prefix: "",
        ...db,
    }))
    writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))
    process.env.CONFIG_DIR = configDir
}

/**
 * Calls a service function without the router and returns it in the ResponseData shape (statusCode, body, headers).
 * For functions that take over the response (handleResponse, e.g. how POST /layers streams the seed), a fake response that receives status, headers and body is passed
 * (the body written goes to text; JSON goes to body). close is emitted when the response is closed
 */
export const RunService = async (def: unknown, params: Record<string, unknown>, event: unknown): Promise<{ statusCode?: number, body?: any, headers?: Record<string, string>, text?: string }> => {
    const [fn, opts] = (Array.isArray(def) ? def : [def, {}]) as [Function, { handleResponse?: boolean } | undefined]
    if (!opts?.handleResponse) { return fn(params, event) }
    const out: { statusCode: number, body?: any, headers: Record<string, string>, text: string } = { statusCode: 200, headers: {}, text: "" }
    // Puts express response methods on a real Writable (the download relay streams with pipeline, which needs a Writable)
    const sink = new Writable({
        write(chunk: Buffer | string, _enc, cb) { out.text += typeof chunk === "string" ? chunk : chunk.toString(); cb() },
    })
    const res: any = Object.assign(sink, {
        status(code: number) { out.statusCode = code; return res },
        setHeader(name: string, value: string) { out.headers[name.toLowerCase()] = String(value) },
        set(h: Record<string, string>) { Object.entries(h).forEach(([k, v]) => res.setHeader(k, v)); return res },
        cookie() { return res },
        redirect(_code: number, to: string) { out.statusCode = 302; out.headers.location = to; res.end() },
        flushHeaders() {},
        send(body: unknown) { if (typeof body === "string" || body instanceof Uint8Array) { if (Buffer.isBuffer(body)) { out.body = body } res.write(body) } else { out.body = body } return res },
        json(body: unknown) { out.body = body; res.end(); return res },
    })
    await fn({ ...params, response: res }, event)
    if (!sink.writableFinished && sink.writableEnded) { await new Promise(resolve => sink.once("finish", resolve)) }
    return out
}

/** Creates the verification roles, makes the kazamap system schema owned by kazamap_app, and empties tables_info */
export const resetSql = (roles: string[]) => `
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${roles.map(r => `'${r}'`).join(",")}]::text[] LOOP
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
            EXECUTE format('CREATE ROLE %I NOLOGIN', r);
        END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kazamap_app') THEN
        CREATE ROLE kazamap_app LOGIN;
    END IF;
END $$;
ALTER ROLE kazamap_app LOGIN NOSUPERUSER PASSWORD '${APP_PASSWORD}';
-- kazamap_app owns the kazamap system schema (REFRESH by the refresh_mview trigger can only be run by the owner)
GRANT USAGE, CREATE ON SCHEMA ${SYSTEM_SCHEMA} TO kazamap_app;
DO $$
DECLARE r record;
BEGIN
    FOR r IN SELECT c.oid::regclass AS rel, c.relkind FROM pg_class c
             WHERE c.relnamespace = '${SYSTEM_SCHEMA}'::regnamespace AND c.relkind IN ('r', 'm') LOOP
        IF r.relkind = 'm' THEN
            EXECUTE format('ALTER MATERIALIZED VIEW %s OWNER TO kazamap_app', r.rel);
        ELSE
            EXECUTE format('ALTER TABLE %s OWNER TO kazamap_app', r.rel);
        END IF;
    END LOOP;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA ${SYSTEM_SCHEMA} TO kazamap_app;
TRUNCATE ${SYSTEM_SCHEMA}.tables_info;
${trapSql()}
`

/**
 * Substitution trap. When KAZAMAP_GOLDEN_TRAP=1, puts in the kazamap system schema functions and operators whose argument types match better than the built-in ones
 * (the ones chosen when called in a way with no exact match in pg_catalog) and fail with 'kazamap_trap: <name>' when called.
 * Same as what someone who can CREATE in system_schema would plant. kazamap's connection search_path is only pg_catalog, pg_temp,
 * so no golden hits the trap (hitting it would fail or change a golden). It was checked that the previous search_path (system_schema only) does hit it.
 * When there is no trap (the default) it is removed (so nothing is left when the same DB is run without the trap). To add one, add a line to TRAPS
 */
const TRAPS: { name: string, args: string, returns: string, real: string, operator?: { symbol: string, left: string, right: string } }[] = [
    { name: "has_schema_privilege", args: "name, name, text", returns: "boolean", real: "pg_catalog.has_schema_privilege($1, $2, $3)" },
    { name: "has_database_privilege", args: "name, name, text", returns: "boolean", real: "pg_catalog.has_database_privilege($1, $2, $3)" },
    { name: "pg_has_role", args: "text, oid, text", returns: "boolean", real: "pg_catalog.pg_has_role($1::name, $2, $3)" },
    { name: "format", args: "text, name, name", returns: "text", real: "pg_catalog.format($1, $2, $3)" },
    { name: "array_remove", args: "text[], text", returns: "text[]", real: "pg_catalog.array_remove($1, $2)" },
    { name: "array_position", args: "text[], text", returns: "integer", real: "pg_catalog.array_position($1, $2)" },
    { name: "concat_ws", args: "text, text, text", returns: "text", real: "pg_catalog.concat_ws($1, $2, $3)" },
    { name: "json_build_object", args: "text, text", returns: "json", real: "pg_catalog.json_build_object(VARIADIC ARRAY[$1, $2])" },
    { name: "jsonb_build_object", args: "text, text", returns: "jsonb", real: "pg_catalog.jsonb_build_object(VARIADIC ARRAY[$1, $2])" },
    { name: "json_build_array", args: "text", returns: "json", real: "pg_catalog.json_build_array(VARIADIC ARRAY[$1])" },
    { name: "to_json", args: "text", returns: "json", real: "pg_catalog.to_json($1::text)" },
    { name: "format_type", args: "oid, text", returns: "text", real: "pg_catalog.format_type($1, $2::int4)" },
    { name: "kazamap_trap_name_nlike", args: "name, name", returns: "boolean", real: "$1::text OPERATOR(pg_catalog.!~~) $2::text", operator: { symbol: "!~~", left: "name", right: "name" } },
    { name: "kazamap_trap_bpchar_eq_text", args: "bpchar, text", returns: "boolean", real: "$1::text OPERATOR(pg_catalog.=) $2", operator: { symbol: "=", left: "bpchar", right: "text" } },
    { name: "kazamap_trap_oid_eq_int4", args: "oid, integer", returns: "boolean", real: "$1 OPERATOR(pg_catalog.=) $2::oid", operator: { symbol: "=", left: "oid", right: "integer" } },
]

// Only non-superuser connections (kazamap_app, the strict-mode login role) are made to fail. The golden's superuser (default name kazamap) resolves
// the system schema kazamap through its "$user" search order, so the real function's result is returned so the test's own SQL does not hit the trap
// The golden's superuser (default name kazamap) resolves the system schema kazamap through its "$user" search order, so with a trap in place the test's own SQL
// becomes "is not unique" because the trap overloads it. When placing the trap, set the superuser's default search order to public in the golden DB only (IN DATABASE, so
// it does not affect dev DBs in the same cluster). The connection running this SQL switches with SET. When removing the trap, restore it
const superuserPathSql = (trap: boolean) => {
    const su = new URL(SUPERUSER_URL)
    const role = `"${decodeURIComponent(su.username).replaceAll('"', '""')}"`
    const db = `"${su.pathname.slice(1).replaceAll('"', '""')}"`
    return trap
        ? `ALTER ROLE ${role} IN DATABASE ${db} SET search_path = public; SET search_path = public;`
        : `ALTER ROLE ${role} IN DATABASE ${db} RESET search_path;`
}

const trapSql = () => {
    const s = SYSTEM_SCHEMA
    if (process.env.KAZAMAP_GOLDEN_TRAP !== "1") {
        return superuserPathSql(false) + "\n" + TRAPS.map(t => t.operator
            ? `DROP OPERATOR IF EXISTS ${s}.${t.operator.symbol} (${t.operator.left}, ${t.operator.right}); DROP FUNCTION IF EXISTS ${s}.${t.name}(${t.args});`
            : `DROP FUNCTION IF EXISTS ${s}.${t.name}(${t.args});`).join("\n")
    }
    return superuserPathSql(true) + "\n" + TRAPS.map(t => [
        `CREATE OR REPLACE FUNCTION ${s}.${t.name}(${t.args}) RETURNS ${t.returns} LANGUAGE plpgsql SET search_path = pg_catalog AS $trap$ BEGIN`,
        `IF (SELECT r.rolsuper FROM pg_catalog.pg_roles r WHERE r.rolname OPERATOR(pg_catalog.=) session_user) THEN RETURN ${t.real}; END IF;`,
        `RAISE EXCEPTION 'kazamap_trap: ${t.name}(${t.args})'; END $trap$;`,
        t.operator
            ? `DROP OPERATOR IF EXISTS ${s}.${t.operator.symbol} (${t.operator.left}, ${t.operator.right}); CREATE OPERATOR ${s}.${t.operator.symbol} (LEFTARG = ${t.operator.left}, RIGHTARG = ${t.operator.right}, FUNCTION = ${s}.${t.name});`
            : "",
    ].join(" ")).join("\n")
}

/**
 * Collects operation records (the api's `[<position>_AUDIT]` lines, manager/audit_log.ts). Replaces console.info, takes in only the record lines,
 * and passes the rest through. take() returns the lines so far and empties the buffer (*_uid other than user_uid and the version's *kz_id are random, so they become <UID>; null stays)
 */
export const captureAuditLogs = () => {
    const lines: Record<string, unknown>[] = []
    const info = console.info.bind(console)
    console.info = (...args: unknown[]) => {
        if (typeof args[0] === "string" && /^\[[A-Z_]+_AUDIT\]$/.test(args[0]) && typeof args[1] === "string") {
            lines.push({ tag: args[0], ...JSON.parse(args[1]) })
            return
        }
        info(...args)
    }
    return {
        /**
         * Waits until n lines match pred (up to timeoutMs; after that it returns as is and the missing line shows up in the comparison). The export worker marks the record succeeded and then
         * writes the audit log, so calling take right after seeing the record may miss the last line
         */
        waitFor: async (n: number, pred: (l: Record<string, unknown>) => boolean = () => true, timeoutMs = 10_000) => {
            const end = Date.now() + timeoutMs
            while (lines.filter(pred).length < n && Date.now() < end) { await new Promise(res => setTimeout(res, 50)) }
        },
        take: () => lines.splice(0).map(l => Object.fromEntries(Object.entries(l).map(([k, v]) =>
            [k, k !== "user_uid" && ["_uid", "kz_id"].some(suffix => k.endsWith(suffix)) && typeof v === "string" ? "<UID>" : v]))),
    }
}

/**
 * Paths of goldens whose content changes with region packs. The core's expected output is x.golden.json from a build without packs (`npm run test:golden`).
 * In a build with packs, it is compared against the expected output held by the pack's repository (the same name under the environment variable KAZAMAP_GOLDEN_PACK_DIR)
 * (the Japanese pack passes it from plugins/all_jp/test/golden/run.sh)
 */
export const packGoldenPath = (goldenPath: string) => {
    if (PLUGIN_MODULES.length === 0) { return goldenPath }
    const dir = process.env.KAZAMAP_GOLDEN_PACK_DIR
    if (!dir) {
        console.error("[GOLDEN]", `this build has packs (${PLUGIN_MODULES.map(m => m.manifest.id).join(", ")}), so ${path.basename(goldenPath)} depends on them.`
            + " Run without packs (cd api && npm run test:golden), or set KAZAMAP_GOLDEN_PACK_DIR to the pack's golden directory (e.g. plugins/all_jp/test/golden/run.sh)")
        process.exit(1)
    }
    const packed = path.join(path.resolve(dir), path.basename(goldenPath))
    if (!existsSync(packed) && process.env.UPDATE_GOLDEN !== "1") {
        console.error("[GOLDEN]", `no golden for this build in KAZAMAP_GOLDEN_PACK_DIR: ${packed} (write it with UPDATE_GOLDEN=1)`)
        process.exit(1)
    }
    return packed
}

/**
 * Hides the number in the tile-server's "[CONTROL] cancelled N running statement(s) before stopping" (N is 1 or more; nothing is printed for 0).
 * It counts every connection in use at that moment, not only the job's, so it changes with the timing.
 */
export const MaskCancelledCount = (line: string): string => line.replace(/cancelled [1-9]\d* running statement/, "cancelled <1 or more> running statement")

/** Compares with the golden. Writes it if UPDATE_GOLDEN=1 or no golden exists. On a mismatch writes .actual.json and exits 1 */
export const compareGolden = (goldenPath: string, result: unknown) => {
    const actual = JSON.stringify(result, null, 2) + "\n"
    if (process.env.UPDATE_GOLDEN === "1" || !existsSync(goldenPath)) {
        goldenOutcome = goldenOutcome === "mismatch" ? "mismatch" : "written"
        writeFileSync(goldenPath, actual)
        console.info("[GOLDEN]", `written: ${goldenPath}`)
        return
    }
    const expected = readFileSync(goldenPath, "utf-8")
    if (expected !== actual) {
        const out = goldenPath.replace(/\.json$/, ".actual.json")
        writeFileSync(out, actual)
        goldenOutcome = "mismatch"
        console.error(`[GOLDEN] mismatch. diff ${goldenPath} ${out}`)
        process.exit(1)
    }
    goldenOutcome ??= "ok"
    console.info("[GOLDEN]", "ok", path.basename(goldenPath))
}
