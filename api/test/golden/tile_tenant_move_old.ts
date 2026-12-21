// Golden test for --copy-system and --drop-old of kazamap-tile tenant move.
// Runs the real cli.ts as a child process (same shape as tile_tenant_move.ts). --drop-old deletes after the reload has gone through, so it starts the real tile-server (tile-server/src/app.ts)
// with Redis (GOLDEN_TMO_REDIS_URL; default redis://localhost:6381/11; FLUSHDB at the start and end). The typed tenant name is passed through a script(1) pseudo-terminal.
//
// Fixtures (names start with golden_tmo_; removed before and after)
// - DBs golden_tmo_a and golden_tmo_b (both have the user table golden_tmo_data.pts).
// - servers.yaml: city-m (a; split setup + render user) and city-n (a; a different owner, and the same render user as city-m).
//
// What it checks
// - Argument errors (--drop-old with --no-reload, --old-su-user alone, not a terminal).
// - --copy-system: copies the old DB's registry (map_configs, map_styles). The epoch is renewed and last_build_failed_at is cleared.
// - --copy-system: if the destination registry is not empty, nothing is copied and servers.yaml is not changed.
// - --drop-old: if the old and new destinations are the same database (an alias of the name), it stops before writing.
// - --drop-old: if the typed name is wrong, nothing is deleted (the switch itself is done).
// - --drop-old: if something outside the schema (a user view) depends on it, nothing is deleted.
// - --drop-old: deletes the two tile-server schemas in the old DB and the old owner role. A connection user that keeps using the same role only gets REVOKE CONNECT,
// and a render user used by other tenants is not deleted. User tables remain.
// - --drop-old: if the new destination's registry is empty (neither --copy-system nor restore was done) and the old registry has rows, nothing is deleted.
// - Passwords are not printed.
//
//   cd api && npx tsx test/golden/tile_tenant_move_old.ts

import { ChildProcess, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Redis } from "ioredis"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_tenant_move_old.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TMO_REDIS_URL ?? "redis://localhost:6381/11")
const REDIS_CONN = { host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }

const P = "golden_tmo_"
const SCHEMA = `${P}tile`
const DATA = `${P}data`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname === "localhost" ? "127.0.0.1" : su.hostname, port: Number(su.port || 5432) }

const DB_A = `${P}a`
const DB_B = `${P}b`
const ROLES = {
    app: { name: `${P}app`, password: "golden-tmo-pass-app-1" },
    owner: { name: `${P}owner` },
    owner2: { name: `${P}owner2` },
    render: { name: `${P}render`, password: "golden-tmo-pass-render-2" },
    nApp: { name: `${P}n_app`, password: "golden-tmo-pass-n-3" },
    nOwner: { name: `${P}n_owner` },
}

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tmo-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const yamlPath = path.join(configDir, "servers.yaml")
const pgpass = path.join(tmp, "pgpass")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const redis = new Redis(REDIS_CONN)

const withDb = async <T>(database: string, fn: (c: pg.Client) => Promise<T>): Promise<T> => {
    const url = new URL(SUPERUSER_URL)
    url.pathname = `/${database}`
    const c = new pg.Client({ connectionString: url.toString() })
    await c.connect()
    try { return await fn(c) } finally { await c.end() }
}

const cleanup = async () => {
    for (const db of [DB_A, DB_B]) { await admin.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(db)} WITH (FORCE)`) }
    for (const role of Object.values(ROLES).map(r => r.name)) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const freePort = () => new Promise<number>(resolve => {
    const s = createServer()
    s.listen(0, "127.0.0.1", () => {
        const port = (s.address() as { port: number }).port
        s.close(() => resolve(port))
    })
})

const ENV_BASE = { CONFIG_DIR: configDir, PGPASSFILE: pgpass, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, ...ENV_BASE }
    delete e.PGPASSWORD
    return e
}

/**
 * Normalizes destinations, dates, colors and terminal control characters in the output.
 * On a terminal npx draws a spinner first (\ | / - each followed by ESC[1G ESC[0K); it is removed before the escapes.
 */
const normalize = (text: string): string[] => text.replace(/\r/g, "").replace(/[\\|/-]\x1b\[1G\x1b\[0K/g, "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\^D/g, "")
    .replaceAll(`${conn.host}:${conn.port}`, "<host>:<port>")
    .replaceAll(`localhost:${conn.port}`, "localhost:<port>")
    .replace(new RegExp(`port: ${conn.port}\\b`, "g"), "port: <port>")
    .replace(/[0-9a-f]{64}/g, "<sha256>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, "<time>")
    .replace(new RegExp(`(?<![\\w/.-])${SU_USER}(?![\\w/.-])`, "g"), "<su>")
    .replace(/version: v\d+\.\d+\.\d+/g, "version: <latest>")
    // The result line of each task for reload (task names, schedule ids).
    .replace(/^(\s+(?:OK|NG)) \S+ .*$/gm, "$1 <task> …")
    // The sessions that are connected now (the count varies from old pool connections right after a reload).
    .replace(/^(\s+connected now as \S+:) .*$/gm, "$1 …")
    .split("\n").map(l => l.trimEnd()).filter(l => l.trim())
    .filter(l => !/^◇ injected env|^\[(Version|Execute|Migrate|Setup)\]|^Progress:|^\[CLI_AUDIT\] \{"cli":"kazamap-tile","command":"reload"/.test(l))

let allOutput = ""

/** Runs cli.ts (stdin is closed, so it is not a terminal). */
const cli = async (...args: string[]) => {
    let out = ""
    const code = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/cli.ts", ...args], { cwd: TILE_DIR, env: env(), stdio: ["ignore", "pipe", "pipe"] })
        child.stdout.on("data", c => { out += c })
        child.stderr.on("data", c => { out += c })
        child.on("exit", resolve)
    })
    allOutput += out
    if (process.env.GOLDEN_TMO_LOG) { console.log(`--- ${args.join(" ")} (${code})\n${out}`) }
    return { code, out: normalize(out) }
}

/** Runs cli.ts in a pseudo-terminal (script(1)). When asked for the tenant name, types answer (stdout and stderr become one). */
const cliTty = async (answer: string | null, ...args: string[]) => {
    const cmd = ["npx", "tsx", "src/cli.ts", ...args]
    const quote = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`
    const scriptCmd = process.platform === "darwin" ? `script -q /dev/null ${cmd.map(quote).join(" ")}` : `script -qec ${quote(cmd.map(quote).join(" "))} /dev/null`
    let out = ""
    let answered = false
    const code = await new Promise<number | null>(resolve => {
        // script(1) fails on terminal settings if stdin is a socket (a Node pipe), so pass a real pipe through bash process substitution (bash ends when script ends).
        const child = spawn("bash", ["-c", `exec ${scriptCmd} < <(cat)`], { cwd: TILE_DIR, env: env(), stdio: ["pipe", "pipe", "pipe"] })
        child.stdout.on("data", c => {
            out += c
            if (!answered && answer !== null && out.includes("Type the tenant name")) {
                answered = true
                child.stdin.write(`${answer}\r`)
            }
        })
        child.stderr.on("data", c => { out += c })
        child.on("exit", code => { child.stdin.end(); resolve(code) })
    })
    allOutput += out
    if (process.env.GOLDEN_TMO_LOG) { console.log(`--- (tty) ${args.join(" ")} (${code})\n${out}`) }
    // The echo of the typed name appears on the same line as the question.
    return { code, out: normalize(out) }
}

const SERVERS = (m: { database: string, owner: string }) => yaml.dump({
    "city-m": {
        auth: "none",
        db: {
            host: conn.host, port: conn.port, database: m.database, user: ROLES.app.name, password: ROLES.app.password,
            system_schema: SCHEMA, system_role: m.owner, render: { user: ROLES.render.name, password: ROLES.render.password },
        },
    },
    "city-n": {
        auth: "none",
        db: {
            host: conn.host, port: conn.port, database: DB_A, user: ROLES.nApp.name, password: ROLES.nApp.password,
            system_schema: `${P}n`, system_role: ROLES.nOwner.name, render: { user: ROLES.render.name, password: ROLES.render.password },
        },
    },
})

const schemas = (database: string) => withDb(database, async c =>
    (await c.query("SELECT nspname::text AS n FROM pg_catalog.pg_namespace WHERE nspname LIKE 'golden_tmo_%' ORDER BY 1")).rows.map(r => r.n))
const roleExists = async (role: string) => !!(await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount
const ledgerOf = (database: string) => withDb(database, async c => ({
    map_configs: (await c.query(`SELECT layer_id, sql_text, epoch, last_build_failed_at IS NOT NULL AS failed FROM ${SCHEMA}.map_configs ORDER BY layer_id`)).rows,
    map_styles: (await c.query(`SELECT map_uid, public_id, style FROM ${SCHEMA}.map_styles ORDER BY map_uid`)).rows,
}))
const dbOfM = () => (yaml.load(readFileSync(yamlPath, "utf-8")) as Record<string, { db: Record<string, unknown> }>)["city-m"].db

const run = async () => {
    await cleanup()
    await redis.flushdb()
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, ["*", "*", "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    for (const db of [DB_A, DB_B]) {
        await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(db)}`)
        await withDb(db, c => c.query(`
            CREATE EXTENSION IF NOT EXISTS postgis;
            CREATE SCHEMA ${DATA};
            CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
            INSERT INTO ${DATA}.pts VALUES (1, ST_SetSRID(ST_MakePoint(139.7, 35.7), 4326));
        `))
    }
    writeFileSync(yamlPath, SERVERS({ database: DB_A, owner: ROLES.owner.name }))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump(REDIS_CONN))

    const out: Record<string, unknown> = {}

    // 01 Prepare: city-m and city-n on a. city-m's registry has two layers (one marked as a failed rebuild) and one map style.
    for (const t of ["city-m", "city-n"]) {
        const r = await cli("tenant", "setup", t, "--su-user", SU_USER)
        if (r.code !== 0) { throw new Error(`tenant setup ${t}: ${r.out.join("\n")}`) }
    }
    await withDb(DB_A, c => c.query(`
        INSERT INTO ${SCHEMA}.map_configs (layer_id, sql_text, geom_column) VALUES ('golden-layer-1', 'SELECT id, geom FROM ${DATA}.pts', 'geom');
        INSERT INTO ${SCHEMA}.map_configs (layer_id, sql_text, geom_column, last_build_failed_at) VALUES ('golden-layer-2', 'SELECT id, geom FROM ${DATA}.pts WHERE id > 0', 'geom', now());
        INSERT INTO ${SCHEMA}.map_styles (map_uid, style, layer_ids, public_id) VALUES ('golden-map-1', '{"version": 8, "layers": []}', '{golden-layer-1}', 'golden-public-1');
    `))
    const ledgerA = await ledgerOf(DB_A)

    // 02 Argument errors.
    const errLines = (r: Awaited<ReturnType<typeof cli>>) => ({ code: r.code, "error": r.out.filter(l => l.startsWith("[kazamap-tile]")) })
    out["02 argument errors"] = {
        "--drop-old with --no-reload": errLines(await cli("tenant", "move", "city-m", "--database", DB_B, "--su-user", SU_USER, "--drop-old", "--no-reload")),
        "--old-su-user alone": errLines(await cli("tenant", "move", "city-m", "--database", DB_B, "--su-user", SU_USER, "--old-su-user", SU_USER)),
        "--drop-old without an admin user": errLines(await cli("tenant", "move", "city-m", "--database", DB_B, "--drop-old")),
        "--drop-old not on a terminal": errLines(await cli("tenant", "move", "city-m", "--database", DB_B, "--su-user", SU_USER, "--drop-old")),
    }

    // 03 --copy-system (a -> b; the same server, so the owner is owner2).
    const copied = await cli("tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--copy-system", "--yes", "--no-reload")
    const ledgerB = await ledgerOf(DB_B)
    out["03 copy with --copy-system"] = {
        code: copied.code,
        "output": copied.out.filter(l => l.startsWith("[tenant move]") || l.startsWith("--copy-system")),
        "servers.yaml points to b": dbOfM().database === DB_B,
        "map_configs": ledgerB.map_configs.map(r => ({ layer_id: r.layer_id, sql_text: r.sql_text, failed: r.failed })),
        "epoch is renewed": ledgerB.map_configs.every(r => !ledgerA.map_configs.some(a => a.epoch === r.epoch)) && ledgerB.map_configs.length === 2,
        "map_styles": ledgerB.map_styles,
        "old DB's registry unchanged": JSON.stringify(await ledgerOf(DB_A)) === JSON.stringify(ledgerA),
    }

    // 04 The destination is not empty (b -> a; a still has a registry).
    const before04 = readFileSync(yamlPath, "utf-8")
    const notEmpty = await cli("tenant", "move", "city-m", "--database", DB_A, "--system-role", ROLES.owner.name, "--su-user", SU_USER, "--copy-system", "--yes", "--no-reload")
    out["04 --copy-system when the destination is not empty"] = {
        code: notEmpty.code,
        "error": notEmpty.out.filter(l => l.includes("--copy-system")),
        "servers.yaml unchanged": readFileSync(yamlPath, "utf-8") === before04,
        "a's registry unchanged": JSON.stringify(await ledgerOf(DB_A)) === JSON.stringify(ledgerA),
    }

    // 05 --drop-old with the same database (localhost is an alias of 127.0.0.1). Stops before writing.
    const sameDb = await cliTty("city-m", "tenant", "move", "city-m", "--host", "localhost", "--su-user", SU_USER, "--drop-old", "--yes")
    out["05 --drop-old with the same database"] = {
        code: sameDb.code,
        "error": sameDb.out.filter(l => l.includes("--drop-old")),
        "servers.yaml unchanged": readFileSync(yamlPath, "utf-8") === before04,
        "b's schemas remain": await schemas(DB_B),
    }

    // From here a reload is needed: start the real tile-server.
    const port = await freePort()
    let child!: ChildProcess
    child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: {
            ...process.env, ...ENV_BASE, LOCAL_CACHE_DIR: path.join(tmp, "cache"), PMTILES_DIR: path.join(tmp, "pmtiles"), TILE_PORT: String(port),
            TILE_SERVER_API_KEY: "golden-tile-key-tmo-admin", TILE_SERVER_AUTH: "", TILE_SERVER_STATUS_INTERVAL_SEC: "1", TILE_PREFETCH_ENABLED: "false",
        },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let tileOut = ""
    child.stdout!.on("data", c => { tileOut += c })
    child.stderr!.on("data", c => { tileOut += c })
    try {
        let up = false
        for (let i = 0; i < 120 && !up; i++) {
            const r = await fetch(`http://127.0.0.1:${port}/healthz`).then(res => res.json() as Promise<any>, () => null)
            up = r?.status === "ok" && (await redis.keys("tile-status:task:*")).length > 0
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${tileOut}`) }
            if (!up) { await sleep(250) }
        }
        if (!up) { throw new Error(`tile-server did not become ok: ${tileOut}`) }

        // 06 The typed name is wrong (b -> a). The switch is done and nothing is deleted.
        const wrong = await cliTty("city-x", "tenant", "move", "city-m", "--database", DB_A, "--system-role", ROLES.owner.name, "--su-user", SU_USER, "--drop-old", "--yes")
        out["06 --drop-old with a wrong typed name"] = {
            code: wrong.code,
            "output": wrong.out.filter(l => /^\[tenant move\]|^\s+(remove|revoke|keep|note)|^\s+(OK|NG)|This cannot be undone/.test(l)),
            "servers.yaml points to a": dbOfM().database === DB_A,
            "b's schemas remain": await schemas(DB_B),
            "owner2 remains": await roleExists(ROLES.owner2.name),
        }

        // 07 Something outside the schema (a user view) depends on it (a -> b; create a view in the old a).
        await withDb(DB_A, c => c.query(`CREATE VIEW ${DATA}.layer_names AS SELECT layer_id FROM ${SCHEMA}.map_configs`))
        const blocked = await cliTty("city-m", "tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--drop-old", "--yes")
        out["07 --drop-old with an outside view depending on it"] = {
            code: blocked.code,
            "output": blocked.out.filter(l => /^\[tenant move\]|^\s+(remove|revoke|keep|note)|^\s+(OK|NG)|This cannot be undone/.test(l)),
            "servers.yaml points to b": dbOfM().database === DB_B,
            "a's schemas remain": await schemas(DB_A),
            "owner remains": await roleExists(ROLES.owner.name),
        }
        await withDb(DB_A, c => c.query(`DROP VIEW ${DATA}.layer_names`))

        // 08 Delete (b -> a. Deletes the old b's tile-server schemas and owner2. The connection user only gets REVOKE CONNECT; the render user stays because city-n uses it).
        const dropped = await cliTty("city-m", "tenant", "move", "city-m", "--database", DB_A, "--system-role", ROLES.owner.name, "--su-user", SU_USER, "--drop-old", "--yes")
        const list = await cli("tenant", "list")
        out["08 delete with --drop-old"] = {
            code: dropped.code,
            "output": dropped.out.filter(l => /^\[tenant move\]|^\[CLI_AUDIT\]|^\s+(remove|revoke|keep|note|connected)|^\s+(OK|NG)|This cannot be undone/.test(l))
                .map(l => l.replace(/"from":"[^"]*"/, '"from":"…"')),
            "servers.yaml points to a": dbOfM().database === DB_A,
            "b's schemas (only the user's golden_tmo_data remains)": await schemas(DB_B),
            "b's user table remains": await withDb(DB_B, async c => (await c.query(`SELECT count(*)::int AS n FROM ${DATA}.pts`)).rows[0].n),
            "roles": { owner2: await roleExists(ROLES.owner2.name), app: await roleExists(ROLES.app.name), render: await roleExists(ROLES.render.name) },
            "app is not in b's datacl": !(await admin.query("SELECT datacl::text AS acl FROM pg_catalog.pg_database WHERE datname = $1", [DB_B])).rows[0].acl?.includes(ROLES.app.name),
            "tenant list": list.out,
        }

        // 09 The new destination's registry is empty (a -> b. b was deleted in 08, so it is an empty registry after preparing. No --copy-system). Nothing is deleted.
        const empty = await cliTty("city-m", "tenant", "move", "city-m", "--database", DB_B, "--system-role", ROLES.owner2.name, "--su-user", SU_USER, "--drop-old", "--yes")
        out["09 --drop-old when the new registry is empty"] = {
            code: empty.code,
            "output": empty.out.filter(l => /^\[tenant move\]|^\s+(remove|revoke|keep|note|connected)|This cannot be undone/.test(l)),
            "servers.yaml points to b": dbOfM().database === DB_B,
            "a's schemas remain": await schemas(DB_A),
            "a's registry unchanged": (await ledgerOf(DB_A)).map_configs.length,
            "owner remains": await roleExists(ROLES.owner.name),
        }
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }

    out["10 no password printed"] = [ROLES.app.password, ROLES.render.password, ROLES.nApp.password, decodeURIComponent(su.password)]
        .filter(v => allOutput.includes(v)).length
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    try { await redis.flushdb() } catch { /* a failed cleanup does not count in the result */ }
    redis.disconnect()
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
