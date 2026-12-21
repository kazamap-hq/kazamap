// Golden test for the tile-server render user (render in db.yaml).
// Starts the real tile-server (tile-server/src/app.ts) as a child process and calls its HTTP API directly (same shape as tile_db_switch.ts; Redis is not used).
// Rewrites db.yaml and restarts, and for each setup checks where user code lands after leaving its role, and the startup warnings.
//
// Fixtures (names start with golden_tru_; removed before and after)
// - Owner role golden_tru_owner, connection user (meta) golden_tru_app (a member of it), schema golden_tru_tile (split setup; created by the migration CLI).
// - Render user golden_tru_render (LOGIN only; can SET ROLE only to the pg_role golden_tru_reader).
// - Roles used as pg_role: golden_tru_reader and golden_tru_other (other is not granted to the render user; the connection user is a member of both).
// - Data schema golden_tru_data (a table of points, and a function probe that leaves its role and tries to read and write map_configs).
//
// What it checks
// - Split setup: user code lands on the render user, which cannot read or write map_configs. The cache table owner is the pg_role. A layer without pg_role, and a layer whose pg_role is not
// granted, run and are created on the connection user's connection. No startup warning is logged.
// - Setup without a render user: unchanged (user code lands on the connection user and can write map_configs, which shows the trap is real). No warning is logged.
// - When the render user is put back, [SECURITY] reports layers that do not run as the render user (a pg_role that is not granted, and layers without pg_role).
// - Setups that give no protection (render user = connection user, or the connection user granted to the render user) are reported with [SECURITY].
// - Strict mode does not look at the render user (render_user is null, no warning). A render user that cannot be used (no user, empty `render:`, cannot log in, cannot SET ROLE to the pg_role) runs on the connection user's connection as before and is reported with [SECURITY] (the map is still served).
//
//   cd api && npx tsx test/golden/tile_render_user.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import * as yaml from "js-yaml"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_render_user.golden.json")

const P = "golden_tru_"
const OWNER = `${P}owner`
const APP = `${P}app`
const RENDER = `${P}render`
const READER = `${P}reader`
const OTHER = `${P}other`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
const VICTIM = "golden-tru-victim"
const KEY = "golden-tile-key-tru"
const PASSWORDS = { app: "golden-tru-pass-app-1", render: "golden-tru-pass-render-2" }

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tru-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)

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
    for (const schema of [SCHEMA, CACHE_SCHEMA, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [RENDER, READER, OTHER, APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_db_switch.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.app })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    // REDIS_URL is empty, just in case: migrate.ts also reads tile-server/.env. migrate.ts does not write redis.yaml now (redis: false in BootstrapConfig),
    // but if redis.yaml appeared in CONFIG_DIR, the tile-server started afterward would connect to the Redis in .env (the dev redis-tile) and take jobs from the dev queue.
    // (An earlier version did this.)
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

/** Membership that allows only SET ROLE (on PG16+: WITH INHERIT FALSE, SET TRUE; before that, GRANT to a NOINHERIT role). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

// probe: user code leaves its role (like RESET ROLE) and tries to read and write tile-server's map_configs. The result goes into the tile as an attribute string.
const SETUP_SQL = `
CREATE ROLE ${RENDER} LOGIN PASSWORD '${PASSWORDS.render}';
CREATE ROLE ${READER} NOLOGIN;
CREATE ROLE ${OTHER} NOLOGIN;
GRANT ${READER}, ${OTHER} TO ${APP};
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
CREATE FUNCTION ${DATA}.probe() RETURNS text LANGUAGE plpgsql VOLATILE AS $$
DECLARE who text; r text; w text; n int;
BEGIN
    PERFORM pg_catalog.set_config('role', 'none', true);
    who := current_user;
    BEGIN
        PERFORM 1 FROM ${SCHEMA}.map_configs LIMIT 1;
        r := 'ok';
    EXCEPTION WHEN insufficient_privilege THEN r := 'denied';
    END;
    BEGIN
        UPDATE ${SCHEMA}.map_configs SET style = '{"golden_tru": "written"}' WHERE layer_id = '${VICTIM}';
        GET DIAGNOSTICS n = ROW_COUNT;
        w := 'ok ' || n;
    EXCEPTION WHEN insufficient_privilege THEN w := 'denied';
    END;
    RETURN 'tru[user=' || who || ' read=' || r || ' write=' || w || ']';
END $$;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER}, ${OTHER};
GRANT SELECT ON ${DATA}.pts TO ${APP}, ${READER}, ${OTHER};
-- pg_role needs CREATE on the cache tables' dedicated schema
GRANT USAGE, CREATE ON SCHEMA ${CACHE_SCHEMA} TO ${READER}, ${OTHER};
`
const FAST_SQL = `SELECT id, geom FROM ${DATA}.pts`
const PROBE_SQL = `SELECT id, ${DATA}.probe() AS who, geom FROM ${DATA}.pts`

// The tile that contains the points (lon 139.01 to 139.05, lat 35).
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const baseDb = { ...conn, user: APP, password: PASSWORDS.app, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let allOutput = ""
let serial = 0

interface Server {
    call: (method: string, urlPath: string, body?: unknown) => Promise<{ status: number, reason?: string }>
    connection: () => Promise<unknown>
    create: (id: string, sql: string, extra?: Record<string, unknown>) => Promise<{ status: number, reason?: string }>
    tile: (id: string) => Promise<Record<string, unknown>>
    /** Render-user warnings among the startup warnings (expected: wait until the line appears when it should). */
    warnings: (expected: boolean) => Promise<string[]>
    /** [CONFIG] when the connection user itself cannot SET ROLE to the layer's pg_role (wait until it appears). */
    connectionWarnings: () => Promise<string[]>
}

/** Writes db.yaml, starts tile-server, runs fn, then stops it. The tile cache location is an empty one on every start. */
const withServer = async <T>(db: Record<string, unknown>, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...baseDb, ...db }))
    const cacheDir = path.join(tmp, `cache${++serial}`)
    mkdirSync(cacheDir)
    const port = await freePort()
    // Go through tsx directly: with npx, SIGTERM may not reach tile-server (same as tile_db_switch.ts).
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c; allOutput += c })
    child.stderr.on("data", c => { output += c; allOutput += c })
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: `Bearer ${KEY}` }
    const call: Server["call"] = async (method, urlPath, body) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { ...headers, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TRU_LOG && !res.ok) { console.log(method, urlPath, (body as any)?.layer_id ?? "", JSON.stringify(json)) }
        return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
    }
    const renderLines = () => output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")
        .filter(l => /render user|db\.yaml render/.test(l))
        .map(l => l.slice(Math.max(0, l.search(/\[(SECURITY|CONFIG)\]/))).trim())
    const server: Server = {
        call,
        connection: async () => {
            const json = await (await fetch(`${base}/connection`, { headers })).json() as any
            const row = json?.rows?.[0] ?? json
            return { sql_mode: row.sql_mode, user: row.user, render_user: row.render_user }
        },
        create: (id, sql, extra = {}) => call("POST", "/layers", { layer_id: id, sql, geom_column: "geom", cache_mode: "direct", mode: "sync", ...extra }),
        tile: async id => {
            const res = await fetch(`${base}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null }
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            const probes = [...new Set(body.toString("latin1").match(/tru\[[^\]]*\]/g) ?? [])]
            return { status: res.status, empty: body.length === 0, ...(probes.length ? { probe: probes } : {}) }
        },
        warnings: async expected => {
            // The startup check (WarnDbSetup) does not wait. For a setup that should warn, wait for the line, then wait briefly for following lines.
            for (let i = 0; expected && i < 40 && renderLines().length === 0; i++) { await sleep(500) }
            await sleep(2500)
            return renderLines()
        },
        connectionWarnings: async () => {
            const lines = () => output.replace(/\x1b\[[0-9;]*m/g, "").split("\n")
                .filter(l => /tile-server's DB user/.test(l))
                .map(l => l.slice(Math.max(0, l.search(/\[CONFIG\]/))).trim())
            for (let i = 0; i < 40 && lines().length === 0; i++) { await sleep(500) }
            return lines()
        },
    }
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await sleep(500)
        }
        return await fn(server)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }
}

/**
  * The row that probe tries to write (checked on an admin connection, then restored). The tile path ends with ROLLBACK, so a write does not remain (whether it could write is seen in probe's string).
  * Creating a cache table COMMITs, so it remains in setups where it can reach.
 */
const victimStyle = async () => {
    const style = (await admin.query(`SELECT style FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [VICTIM])).rows[0]?.style ?? null
    await admin.query(`UPDATE ${SCHEMA}.map_configs SET style = NULL WHERE layer_id = $1`, [VICTIM])
    return style
}
/** Number of tables in the cache table schema, per owner (also checks that failed creations leave nothing). */
const cacheOwners = async () => (await admin.query(
    `SELECT tableowner::text AS owner, count(*)::int AS tables FROM pg_catalog.pg_tables WHERE schemaname = $1 GROUP BY 1 ORDER BY 1`, [CACHE_SCHEMA])).rows

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    await grantSetOnly(READER, RENDER)
    const render = { user: RENDER, password: PASSWORDS.render }

    const out: Record<string, unknown> = {}

    out["01 split setup (the render user owns nothing)"] = await withServer({ render }, async s => ({
        "GET /connection": await s.connection(),
       "create": {
            "victim layer": await s.create(VICTIM, FAST_SQL, { pg_role: READER }),
            "probe (direct, pg_role)": await s.create("golden-tru-probe", PROBE_SQL, { pg_role: READER }),
            "cache, pg_role": await s.create("golden-tru-cache", FAST_SQL, { pg_role: READER, cache_mode: "cache" }),
            // Leaving the role in the middle of creation lands on the render user, which cannot reach the dedicated schema, so the whole creation fails (42501; nothing is left).
            "probe cache (the escaped session cannot reach the dedicated schema either)": await s.create("golden-tru-probe-cache-a", PROBE_SQL, { pg_role: READER, cache_mode: "cache" }),
            "no pg_role (runs on the connection user's connection and passes)": await s.create("golden-tru-self-a", FAST_SQL),
            "pg_role not GRANTed to the render user (runs on the connection user's connection and passes)": await s.create("golden-tru-other-a", FAST_SQL, { pg_role: OTHER }),
        },
        "tile": {
            "probe: the escaped session is the render user and cannot reach map_configs": await s.tile("golden-tru-probe"),
            "cache": await s.tile("golden-tru-cache"),
        },
        "victim row's style (stays null)": await victimStyle(),
        "cache tables (owned by pg_role; none from failed creations)": await cacheOwners(),
        "warnings ([SECURITY]: when a layer with a pg_role that is not GRANTed was created)": await s.warnings(false),
    }))

    out["02 setup without a render user (as before)"] = await withServer({}, async s => ({
        "GET /connection": await s.connection(),
       "create": {
            "no pg_role": await s.create("golden-tru-self-b", FAST_SQL),
            "cache without pg_role": await s.create("golden-tru-self-cache-b", FAST_SQL, { cache_mode: "cache" }),
            "pg_role the connection user is a member of": await s.create("golden-tru-other-b", FAST_SQL, { pg_role: OTHER }),
            "probe cache (cache table creation COMMITs)": await s.create("golden-tru-probe-cache-b", PROBE_SQL, { pg_role: READER, cache_mode: "cache" }),
        },
        "tile": {
            "probe: the escaped session is the connection user and can write map_configs": await s.tile("golden-tru-probe"),
            "cache": await s.tile("golden-tru-cache"),
            "no pg_role": await s.tile("golden-tru-self-b"),
        },
        "victim row's style (written by creating the probe cache)": await victimStyle(),
        "cache tables (cache without pg_role is owned by the connection side)": await cacheOwners(),
        "startup warnings (none)": await s.warnings(false),
    }))

    out["03 restore the render user (layers created while it was omitted)"] = await withServer({ render }, async s => ({
        "startup warnings ([SECURITY]: layers with a non-GRANTed pg_role or no pg_role)": await s.warnings(true),
        "tile": {
            "probe": await s.tile("golden-tru-probe"),
            "pg_role not GRANTed to the render user (served on the connection user's connection)": await s.tile("golden-tru-other-b"),
            "no pg_role (served on the connection user's connection)": await s.tile("golden-tru-self-b"),
            "cache without pg_role (can read cache tables owned by the connection side)": await s.tile("golden-tru-self-cache-b"),
        },
    }))

    // The connection user's own missing GRANT (no render user is set): reported with [CONFIG] at startup. No GRANT is made.
    await admin.query(`REVOKE ${OTHER} FROM ${APP}`)
    try {
        out["03b the connection user cannot SET ROLE to the layer's pg_role"] = await withServer({}, async s => ({
            "startup warnings ([CONFIG])": await s.connectionWarnings(),
            "tile (layers of that role fail)": await s.tile("golden-tru-other-b"),
            "tile (layers of other roles are served)": await s.tile("golden-tru-cache"),
        }))
    } finally {
        await admin.query(`GRANT ${OTHER} TO ${APP}`)
    }

    out["04 the render user is the connection user itself (no protection)"] = await withServer({ render: { user: APP, password: PASSWORDS.app } }, async s => ({
        "GET /connection": await s.connection(),
        "startup warnings ([SECURITY])": await s.warnings(true),
        "tile (probe: can write map_configs)": await s.tile("golden-tru-probe"),
        "create probe cache": await s.create("golden-tru-probe-cache-c", PROBE_SQL, { pg_role: READER, cache_mode: "cache" }),
        "victim row's style (written by creating the probe cache)": await victimStyle(),
    }))

    await grantSetOnly(APP, RENDER)
    try {
        out["05 connection user GRANTed to the render user (no protection)"] = await withServer({ render }, async s => ({
            "startup warnings ([SECURITY])": await s.warnings(true),
        }))
    } finally {
        await admin.query(`REVOKE ${APP} FROM ${RENDER}`)
    }

    out["06 strict mode (the render user is not checked)"] = await withServer({ render, sql_mode: "strict" }, async s => ({
        "GET /connection": await s.connection(),
        "startup warnings (none)": await s.warnings(false),
    }))

    out["07 render has no user"] = await withServer({ render: { password: PASSWORDS.render } }, async s => ({
        "GET /connection": await s.connection(),
        "startup warnings ([SECURITY])": await s.warnings(true),
        "tile (served on the connection user's connection = no protection)": await s.tile("golden-tru-probe"),
    }))

    // Only `render:` (YAML null; the line below is commented out) is also treated as having no user (it must not fail silently, so [SECURITY] is logged).
    out["08 render is empty (null)"] = await withServer({ render: null }, async s => ({
        "GET /connection": await s.connection(),
        "startup warnings ([SECURITY])": await s.warnings(true),
        "tile (served on the connection user's connection = no protection)": await s.tile("golden-tru-probe"),
    }))

    // The render user cannot log in (one attempt at startup, which is reported; layers run on the connection user's connection).
    out["09 wrong render user password"] = await withServer({ render: { user: RENDER, password: "golden-tru-wrong" } }, async s => ({
        "startup warnings ([SECURITY])": await s.warnings(true),
        "tile (served on the connection user's connection = no protection)": await s.tile("golden-tru-probe"),
    }))

    // If the render user cannot connect at startup because of a temporary failure (here, the connection limit), it reconnects after a delay and returns to the render connection once connected
    // (the reconnect runs every 30 seconds, so this case waits a little over 30 seconds).
    await admin.query(`ALTER ROLE ${RENDER} CONNECTION LIMIT 0`)
    try {
        out["09b cannot connect at startup because of the connection limit, connects later"] = await withServer({ render }, async s => {
            const before = await s.warnings(true)
            await admin.query(`ALTER ROLE ${RENDER} CONNECTION LIMIT -1`)
            for (let i = 0; i < 90 && !(await s.warnings(false)).some(l => /connected as the render user/.test(l)); i++) { await sleep(500) }
            return {
                "startup warnings ([SECURITY], reconnecting)": before,
                "log after connecting": (await s.warnings(false)).slice(before.length),
                "tile (back on the render user's connection)": await s.tile("golden-tru-probe"),
            }
        })
    } finally {
        await admin.query(`ALTER ROLE ${RENDER} CONNECTION LIMIT -1`)
    }

    out["10 no password printed"] = Object.entries(PASSWORDS)
        .filter(([, p]) => allOutput.includes(p) || JSON.stringify(out).includes(p)).map(([n]) => n)
    if (process.env.GOLDEN_TRU_LOG) { console.log(allOutput) }
    return out
}

let result: unknown
try {
    result = await run()
} finally {
    try { await cleanup() } catch (e) { console.error("[GOLDEN] cleanup", e) }
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
process.exit(0)
