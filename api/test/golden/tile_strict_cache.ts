// Golden test for cache creation in strict mode (via the pg_role login connection).
// Starts the real tile-server (tile-server/src/app.ts) as a child process and writes sql_mode: strict and roles (the pg_role login connections) to db.yaml.
// Same shape as tile_render_user.ts (Redis is not used). This one covers cache creation that uses a pg_role login connection in strict mode
// (tile_render_user.ts covers the simple-mode render user; no other golden went through this path, via login x persist, so a write hole there went unnoticed).
//
// What it checks
// - Cache creation is not a CTAS but "COPY TO on the RO connection, then an empty table plus COPY FROM on the RW connection" (copyMaterialize). SQL with various column types, SRIDs and
// parameters produces a cache table with the same contents as a CTAS (checked by column types, row count, geom SRID and values).
// - Writes in user SQL are rejected by the READ ONLY RO connection:
// - An INSERT inside a VOLATILE function (one that pg_role's privileges allow) fails with read_only_sql_transaction; if the function catches it and returns 'denied', the cache is still created. The audit table stays empty.
// - A data-modifying CTE (WITH ... INSERT) cannot be caught, so the whole creation fails (sql_execution_error). The audit table stays empty.
// - Contrast: in simple mode (no boundary) the same SQL write goes through (it is left in the audit table, which shows the hole is real; the CTAS case).
//
//   cd api && npx tsx test/golden/tile_strict_cache.ts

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
const GOLDEN_PATH = path.join(HERE, "tile_strict_cache.golden.json")

const P = "golden_tsc_"
const OWNER = `${P}owner`
const APP = `${P}app`
const LOGIN = `${P}login`
const READER = `${P}reader`
const SCHEMA = `${P}tile`
const CACHE_SCHEMA = `${SCHEMA}_cache`
const DATA = `${P}data`
// Strict mode returns 503 for weak keys (under 32 chars, example values), so use a value of 32 chars or more.
const KEY = "golden-tsc-strong-api-key-0123456789abcdef"
const PASSWORDS = { app: "golden-tsc-pass-app-1", login: "golden-tsc-pass-login-2" }

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tsc-"))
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
    for (const role of [LOGIN, READER, APP, OWNER]) {
        if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
            await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
        }
    }
}

/** Creates the tile-server schema with the migration CLI (tile-server/src/migrate.ts --su-user), same shape as tile_render_user.ts. */
const createTileSchema = async () => {
    const { PrepareOwnerRole } = await import("kazamap-shared/helpers/owner_role")
    await admin.query("BEGIN")
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORDS.app })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, conn.database, SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

/** Membership that allows only SET ROLE (on PG16+: WITH INHERIT FALSE, SET TRUE). */
const grantSetOnly = async (role: string, to: string) => {
    const version = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v)
    await admin.query(version >= 160000 ? `GRANT ${role} TO ${to} WITH INHERIT FALSE, SET TRUE` : `ALTER ROLE ${to} NOINHERIT; GRANT ${role} TO ${to}`)
}

// A write trap: an INSERT that pg_role (READER)'s privileges allow. READ ONLY rejects it with read_only_sql_transaction.
// The function catches it and returns 'denied', so the cache is still created (a data-modifying CTE that is not caught fails the whole creation; that is a separate case).
const SETUP_SQL = `
CREATE ROLE ${LOGIN} LOGIN PASSWORD '${PASSWORDS.login}';
CREATE ROLE ${READER} NOLOGIN;
GRANT ${READER} TO ${APP};
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.feat (id int PRIMARY KEY, name text, pop numeric(10,2), ok boolean, ts timestamptz, tags text[], geom geometry(Point, 4326));
INSERT INTO ${DATA}.feat SELECT g, 'n' || g, g * 1.5, g % 2 = 0, timestamptz '2026-01-01 00:00:00+00' + (g || ' days')::interval,
    ARRAY['t' || g, 'u' || g], ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
CREATE TABLE ${DATA}.audit (note text);
GRANT INSERT, SELECT ON ${DATA}.audit TO ${READER};
CREATE FUNCTION ${DATA}.writes() RETURNS text LANGUAGE plpgsql VOLATILE AS $$
BEGIN
    INSERT INTO ${DATA}.audit VALUES ('written by cache build');
    RETURN 'wrote';
EXCEPTION WHEN read_only_sql_transaction THEN RETURN 'denied_readonly';
         WHEN insufficient_privilege THEN RETURN 'denied_priv';
END $$;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER};
GRANT SELECT ON ${DATA}.feat TO ${APP}, ${READER};
GRANT EXECUTE ON FUNCTION ${DATA}.writes() TO ${APP}, ${READER};
-- pg_role needs CREATE on the cache tables' dedicated schema
GRANT USAGE, CREATE ON SCHEMA ${CACHE_SCHEMA} TO ${READER};
`

// Various column types (reproducing coldef). geom becomes 2D in 3857.
const TYPES_SQL = `SELECT id, name, pop, ok, ts, tags, geom FROM ${DATA}.feat ORDER BY id`
// Parameters ($1; checks inlineLiterals / substituteParams). A string literal '$1' is not touched.
const PARAM_SQL = `SELECT id, name, '$1 is a label' AS note, geom FROM ${DATA}.feat WHERE id >= $1 ORDER BY id`
// A VOLATILE write (the function catches it).
const WRITE_SQL = `SELECT id, ${DATA}.writes() AS w, geom FROM ${DATA}.feat ORDER BY id`
// A data-modifying CTE (cannot be caught, so the whole creation fails).
const CTE_SQL = `WITH ins AS (INSERT INTO ${DATA}.audit VALUES ('written by cte') RETURNING 1) SELECT f.id, f.geom FROM ${DATA}.feat f ORDER BY f.id`

const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

const baseDb = { ...conn, user: APP, password: PASSWORDS.app, system_schema: SCHEMA, system_prefix: "", system_role: OWNER }
let serial = 0

interface Server {
    create: (id: string, sql: string, extra?: Record<string, unknown>) => Promise<{ status: number, reason?: string }>
    tile: (id: string) => Promise<Record<string, unknown>>
}

const withServer = async <T>(db: Record<string, unknown>, fn: (s: Server) => Promise<T>): Promise<T> => {
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({ ...baseDb, ...db }))
    const cacheDir = path.join(tmp, `cache${++serial}`)
    mkdirSync(cacheDir)
    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c; if (process.env.TSC_LOG) process.stderr.write(c) })
    child.stderr.on("data", c => { output += c; if (process.env.TSC_LOG) process.stderr.write(c) })
    const base = `http://127.0.0.1:${port}`
    const headers = { Authorization: `Bearer ${KEY}` }
    const server: Server = {
        create: async (id, sql, extra = {}) => {
            const res = await fetch(`${base}/layers`, {
                method: "POST", headers: { ...headers, "Content-Type": "application/json" },
                body: JSON.stringify({ layer_id: id, sql, geom_column: "geom", cache_mode: "cache", mode: "sync", ...extra }),
            })
            const json = await res.json().catch(() => null) as any
            if (process.env.TSC_LOG && !res.ok) { console.error("[CREATE_FAIL]", id, JSON.stringify(json)) }
            return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}) }
        },
        tile: async id => {
            const res = await fetch(`${base}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
            if (!res.ok) {
                const json = await res.json().catch(() => null) as any
                return { status: res.status, reason: json?.reason ?? null }
            }
            const raw = Buffer.from(await res.arrayBuffer())
            const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
            return { status: res.status, empty: body.length === 0, bytes: body.length > 0 }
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

/** The cache table that was created (from the active row of materialized_queries). */
const cacheTableOf = async (layerId: string): Promise<{ schema: string; name: string } | null> => {
    const row = (await admin.query(
        `SELECT cache_table_name, cache_table_schema FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 AND status = 'active'`, [layerId])).rows[0]
    if (!row?.cache_table_name) { return null }
    return { schema: row.cache_table_schema ?? SCHEMA, name: row.cache_table_name }
}

/** Columns and types of the cache table (whether it matches a CTAS). */
const cacheColumns = async (t: { schema: string; name: string }) => (await admin.query(
    `SELECT a.attname::text AS name, pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
     FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = pg_catalog.format('%I.%I', $1::text, $2::text)::regclass AND a.attnum > 0 AND NOT a.attisdropped
     ORDER BY a.attnum`, [t.schema, t.name])).rows

/** Contents of the cache table (row count, geom SRID, a few values of the first row). */
const cacheContents = async (t: { schema: string; name: string }) => {
    const ident = `${pg.escapeIdentifier(t.schema)}.${pg.escapeIdentifier(t.name)}`
    const n = (await admin.query(`SELECT count(*)::int AS n FROM ${ident}`)).rows[0].n
    const srids = (await admin.query(`SELECT DISTINCT ST_SRID(geom) AS srid FROM ${ident} ORDER BY 1`)).rows.map(r => r.srid)
    const ids = (await admin.query(`SELECT id FROM ${ident} ORDER BY id`)).rows.map(r => r.id)
    return { rows: n, geom_srids: srids, ids }
}

const auditCount = async () => (await admin.query(`SELECT count(*)::int AS n FROM ${DATA}.audit`)).rows[0].n
const cacheOwners = async () => (await admin.query(
    `SELECT tableowner::text AS owner, count(*)::int AS tables FROM pg_catalog.pg_tables WHERE schemaname = $1 GROUP BY 1 ORDER BY 1`, [CACHE_SCHEMA])).rows

const describeCache = async (layerId: string) => {
    const t = await cacheTableOf(layerId)
    if (!t) { return null }
    return { columns: await cacheColumns(t), ...(await cacheContents(t)), owner: (await admin.query(
        `SELECT tableowner::text AS o FROM pg_catalog.pg_tables WHERE schemaname = $1 AND tablename = $2`, [t.schema, t.name])).rows[0]?.o }
}

const run = async () => {
    await cleanup()
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump(baseDb))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    await grantSetOnly(READER, LOGIN)   // the login role can SET ROLE to pg_role
    await grantSetOnly(READER, APP)     // the connection user too (it does SET ROLE to the owner for GC and DROP)
    const roles = { [READER]: { user: LOGIN, password: PASSWORDS.login } }

    const out: Record<string, unknown> = {}

    out["01 strict mode: building the cache by COPY (column types, SRID, parameters, write blocking)"] = await withServer({ sql_mode: "strict", roles }, async s => {
        const typesCreate = await s.create("golden-tsc-types", TYPES_SQL, { pg_role: READER })
        const paramCreate = await s.create("golden-tsc-param", PARAM_SQL, { pg_role: READER, values: [3] })
        const paramTable = await cacheTableOf("golden-tsc-param")
        // Checks that the string literal '$1 is a label' was not replaced ($1 substitution applies only to positional parameters in WHERE).
        const paramNote = paramTable ? (await admin.query(
            `SELECT DISTINCT note FROM ${pg.escapeIdentifier(paramTable.schema)}.${pg.escapeIdentifier(paramTable.name)}`)).rows.map(r => r.note) : null
        const writeCreate = await s.create("golden-tsc-write", WRITE_SQL, { pg_role: READER })
        const auditAfterWrite = await auditCount()
        const cteCreate = await s.create("golden-tsc-cte", CTE_SQL, { pg_role: READER })
        const auditAfterCte = await auditCount()
        return {
            "various column types": { "create": typesCreate, "cache table": await describeCache("golden-tsc-types"), "tile": await s.tile("golden-tsc-types") },
            "parameters (id >= $1=3; the '$1' literal is left alone)": { "create": paramCreate, "cache table": await describeCache("golden-tsc-param"), "note (the '$1' in the string stays)": paramNote },
            "VOLATILE write (swallowed by the function)": { "create": writeCreate, "cache table": await describeCache("golden-tsc-write"), "audit row count (not written = 0)": auditAfterWrite },
            "data-modifying CTE (cannot be swallowed = creation fails)": { "create": cteCreate, "cache table (not created)": await cacheTableOf("golden-tsc-cte"), "audit row count (not written = 0)": auditAfterCte },
            "cache table owner (pg_role)": await cacheOwners(),
        }
    })

    // Contrast: simple mode (no boundary) lets the same write through (a CTAS; it is left in the audit table, which shows the hole is real). Creating a cache here needs neither a render user nor roles (it runs on the connection user).
    await admin.query(`TRUNCATE ${DATA}.audit`)
    out["02 contrast: simple mode lets the write through (CTAS; shows the trap is real)"] = await withServer({}, async s => {
        const writeCreate = await s.create("golden-tsc-write-simple", WRITE_SQL, { pg_role: READER })
        return {
            "VOLATILE write": { "create": writeCreate, "audit row count (written = 1 or more)": await auditCount() },
        }
    })

    await cleanup()
    await admin.end()
    await compareGolden(GOLDEN_PATH, out)
}

await run()
