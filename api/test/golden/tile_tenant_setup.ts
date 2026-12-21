// Golden test for tile-server's migrate lines and the admin CLI (kazamap-tile).
// Runs the real migrate.ts (migrate at every startup), cli.ts (kazamap-tile) and app.ts as child processes (same shape as tile_tenants.ts; Redis is not used).
// db.yaml is not placed (a process with only the tenants of servers.yaml).
//
// Fixtures (names start with golden_ts_; removed before and after)
// - DB golden_ts_a: city-x (split setup, with system_role; the tile-server schema does not exist yet).
// - DB golden_ts_b: city-y (not split: the connection user creates the schema) and city-z (split setup; returned to an older version of v0).
// - A table of points golden_ts_data.pts in each DB (the tile attributes carry current_database() and current_user).
//
// What it checks
// - Expansion of $T_v1{...} ($T{} and $T_v0{} are the table without a version; $T_v1{} is _v1).
// - Migrate at every startup (no arguments): tenants that are not split run, and tenants that are split are not run and get guidance. It runs even without db.yaml.
// - A tenant that predates the server's migrate (city-x) returns 503 db_version_uninitialized for that tenant only (marked tenant_setup). The startup log shows the tenant setup command.
// - Errors of kazamap-tile tenant setup (no admin user, an admin user that differs when there is no system_role, default, an unknown tenant).
// - After tenant setup, it serves (the schema owner is system_role, and queries run as the connection user).
// - A tenant whose v0 is older than the code is outdated (not uninitialized). kazamap-tile migrate --tenant --su-user brings it up.
// - The output of config check and tenant list.
// - Section 11: tenant setup creates the connection user and the render user (SCRAM verifiers), and grants the cache schema, SELECT on render_select, membership and CONNECT.
// A bad render_select or a missing table (nothing changes), a GRANT lost by recreating a table restored by tenant grant, and a notice for security_invoker views.
// - Continuation of 11: existing connection and render users also get LOGIN and the servers.yaml password again (roles created by hand and left NOLOGIN).
// If the connection user is a powerful role, it stops without redoing them.
// - Section 12: a PEM written directly in db.ssl.ca of servers.yaml (a `ca: |` block) connects. The golden DB does not use TLS, so a local relay answers S to SSLRequest,
// ends TLS and forwards the content to the DB. Without servername (the IP and the CN do not match), or with another CA, it cannot connect.
//
//   cd api && npx tsx test/golden/tile_tenant_setup.ts

import { execFileSync, spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { connect as netConnect, createServer, type Server, type Socket } from "node:net"
import { TLSSocket } from "node:tls"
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
const GOLDEN_PATH = path.join(HERE, "tile_tenant_setup.golden.json")

const P = "golden_ts_"
const SCHEMA = `${P}tile`
const OLD_SCHEMA = `${P}old`
const DATA = `${P}data`
const KEY = "golden-tile-key-ts-admin"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432) }

const DB_A = `${P}a`
const DB_B = `${P}b`
const ROLES = {
    aApp: { name: `${P}a_app`, password: "golden-ts-pass-a-1" },
    aOwner: { name: `${P}a_owner` },
    bApp: { name: `${P}b_app`, password: "golden-ts-pass-b-2" },
    zApp: { name: `${P}z_app`, password: "golden-ts-pass-z-3" },
    zOwner: { name: `${P}z_owner` },
    // 11: the connection user and render user that tenant setup creates (not created beforehand).
    wApp: { name: `${P}w_app`, password: "golden-ts-pass-w-4" },
    wOwner: { name: `${P}w_owner` },
    wRender: { name: `${P}w_render`, password: "golden-ts-pass-w-5" },
}

const SERVERS = {
    "city-x": { db: { ...conn, database: DB_A, user: ROLES.aApp.name, password: ROLES.aApp.password, system_schema: SCHEMA, system_role: ROLES.aOwner.name }, auth: "none" },
    "city-y": { db: { ...conn, database: DB_B, user: ROLES.bApp.name, password: ROLES.bApp.password, system_schema: SCHEMA }, auth: "none" },
    "city-z": { db: { ...conn, database: DB_B, user: ROLES.zApp.name, password: ROLES.zApp.password, system_schema: OLD_SCHEMA, system_role: ROLES.zOwner.name }, auth: "none" },
}

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-ts-"))
const configDir = path.join(tmp, "config")
mkdirSync(configDir)
const pgpass = path.join(tmp, "pgpass")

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

/** Connects to the DB as su and runs fn. */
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

const env = (): NodeJS.ProcessEnv => {
    const e: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0", NO_COLOR: "1" }
    delete e.PGPASSWORD
    return e
}

/** The latest tile-server v0 version (normalized to <latest> so the golden need not be rewritten each time a version is added). */
const LATEST = readdirSync(path.join(TILE_DIR, "migrate", "v0")).map(n => n.match(/^v(\d+\.\d+\.\d+)$/)?.[1]).filter(Boolean)
    .sort((a, b) => a!.localeCompare(b!, "en", { numeric: true })).at(-1)!

/** Normalizes destinations, versions and colors in the output. */
const normalize = (text: string): string[] => text.replace(/\x1b\[[0-9;]*m/g, "")
    .replaceAll(`${conn.host}:${conn.port}`, "<host>:<port>")
    .replaceAll(LATEST, "<latest>")
    .replace(new RegExp(`(?<![\\w/.-])${SU_USER}(?![\\w/.-])`, "g"), "<su>")
    .split("\n").map(l => l.trimEnd()).filter(l => l.trim())
    // Drop the dotenv notice (it changes every time) and the per-file progress (it changes whenever a version is added).
    .filter(l => !/^◇ injected env|^\[(Version|Execute)\]|^Progress:/.test(l))

/** Runs tsx in tile-server/ (migrate.ts, cli.ts). stdin is closed (so it cannot ask for a password). stdout and stderr are kept apart because lines can interleave. */
const runTile = async (script: string, args: string[] = []): Promise<{ code: number | null, stdout: string, stderr: string }> => {
    let stdout = ""
    let stderr = ""
    const code = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", script, ...args], { cwd: TILE_DIR, env: env(), stdio: ["ignore", "pipe", "pipe"] })
        child.stdout.on("data", c => { stdout += c })
        child.stderr.on("data", c => { stderr += c })
        child.on("exit", resolve)
    })
    if (process.env.GOLDEN_TS_LOG) { console.log(`--- ${script} ${args.join(" ")} (${code})\n${stdout}\n${stderr}`) }
    return { code, stdout, stderr }
}
const cli = async (...args: string[]) => {
    const r = await runTile("src/cli.ts", args)
    return { code: r.code, stdout: normalize(r.stdout), stderr: normalize(r.stderr) }
}

/** db_versions of that DB and schema: the number of rows per line, whether unfinished rows exist, and whether the system column exists. */
const versionsOf = (database: string, schema: string) => withDb(database, async c => {
    const t = `${pg.escapeIdentifier(schema)}.db_versions`
    const hasColumn = !!(await c.query(`SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid = $1::regclass AND attname = 'system' AND NOT attisdropped`, [t])).rowCount
    const rows = (await c.query(`SELECT COALESCE(to_jsonb(d) ->> 'system', '(no column)') AS system, count(*)::int AS n, bool_and(finished_at IS NOT NULL) AS finished FROM ${t} d GROUP BY 1 ORDER BY 1`)).rows
    return { "system column": hasColumn, "systems": rows.map(r => r.system), "all finished": rows.every(r => r.finished) }
})

const schemaOwner = (database: string, schema: string) => withDb(database, async c =>
    (await c.query(`SELECT pg_catalog.pg_get_userbyid(nspowner) AS o FROM pg_catalog.pg_namespace WHERE nspname = $1`, [schema])).rows[0]?.o ?? null)

const WHO_SQL = `SELECT id, 'ts[' || current_database() || '/' || current_user || ']' AS who, geom FROM ${DATA}.pts`
const Z = 10
const TILE_X = Math.floor((139.03 + 180) / 360 * 2 ** Z)
const TILE_Y = Math.floor((1 - Math.asinh(Math.tan(35 * Math.PI / 180)) / Math.PI) / 2 * 2 ** Z)

let allOutput = ""

const run = async () => {
    await cleanup()
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, [conn.host, conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => esc(String(v))).join(":") + "\n", { mode: 0o600 })
    for (const r of [ROLES.aApp, ROLES.bApp, ROLES.zApp]) {
        await admin.query(`CREATE ROLE ${pg.escapeIdentifier(r.name)} LOGIN PASSWORD ${pg.escapeLiteral(r.password)}`)
    }
    for (const db of [DB_A, DB_B]) {
        await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(db)}`)
        await withDb(db, c => c.query(`
            CREATE EXTENSION IF NOT EXISTS postgis;
            CREATE SCHEMA ${DATA};
            CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
            INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
            GRANT USAGE ON SCHEMA ${DATA} TO PUBLIC;
            GRANT SELECT ON ${DATA}.pts TO PUBLIC;
        `))
    }
    // city-y creates the schema with the connection user itself (not split; the extension is installed beforehand).
    await admin.query(`GRANT CREATE ON DATABASE ${pg.escapeIdentifier(DB_B)} TO ${pg.escapeIdentifier(ROLES.bApp.name)}`)
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(SERVERS))

    const out: Record<string, unknown> = {}

    // 01 Expansion of $T_v1{} (in this golden's process, add one tenant set and expand).
    const db = await import("kazamap-shared/helpers/db")
    db.RegisterTenant("golden-ts-expand", { host: "x", user: "x", database: "x", system_schema: "s", system_prefix: "p_" } as any)
    out["01 expansion of $T_v1{}"] = db.RunInTenant("golden-ts-expand", () => ({
        "$T{a}": db.ExpandSchema("$T{a}"),
        "$T_v0{a}": db.ExpandSchema("$T_v0{a}"),
        "$T_v1{a}": db.ExpandSchema("$T_v1{a}"),
        "$T_v12{a}": db.ExpandSchema("$T_v12{a}"),
        "$T_v1{ is also recognized as a template (HasSchemaTemplate; used by code that builds SQL with embedded identifiers)": db.HasSchemaTemplate(`SELECT '$T_v1{x}'`),
    }))

    // 02 Migrate at every startup (no arguments; there is no db.yaml).
    const startup = await runTile("src/migrate.ts")
    out["02 migrate at every startup (no db.yaml, tenants only)"] = {
        "exit code": startup.code,
        "log": normalize(startup.stdout + startup.stderr).filter(l => /^\[Migrate\] (tenant |admin and regular users|version:|failed|done|no db\.yaml)/.test(l)),
        "db_versions of city-y (not split)": await versionsOf(DB_B, SCHEMA),
        "schema owner of city-y": await schemaOwner(DB_B, SCHEMA),
        "schema of city-x (split setup)": await schemaOwner(DB_A, SCHEMA),
    }

    // city-z: prepare it as a split setup, then return it to v0.0.0 (the rows of later v0 versions are deleted). The versions after v0.0.0 do not
    // change the tables, so running them again works.
    const zSetup = await cli("tenant", "setup", "city-z", "--su-user", SU_USER)
    if (zSetup.code !== 0) { throw new Error(`tenant setup city-z: ${[...zSetup.stdout, ...zSetup.stderr].join("\n")}`) }
    await withDb(DB_B, c => c.query(`
        DELETE FROM ${OLD_SCHEMA}.db_versions WHERE system = 'v0' AND (major, minor, patch) > (0, 0, 0);
    `))

    out["03 config check (city-x not yet set up, city-z outdated)"] = await cli("config", "check")

    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...env(), LOCAL_CACHE_DIR: path.join(tmp, "cache"), TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, TILE_SERVER_AUTH: "" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    child.stdout.on("data", c => { allOutput += c })
    child.stderr.on("data", c => { allOutput += c })
    const base = `http://127.0.0.1:${port}`

    const create = async (tenant: string, id: string) => {
        const res = await fetch(`${base}/v1/${tenant}/layers`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ layer_id: id, sql: WHO_SQL, geom_column: "geom", cache_mode: "direct", mode: "sync" }),
        })
        const json = await res.json().catch(() => null) as any
        if (process.env.GOLDEN_TS_LOG && !res.ok) { console.log(tenant, res.status, JSON.stringify(json)) }
        // Version numbers are normalized (the DB's version is db_older: older than the latest).
        const message = json?.message && typeof json.message === "object"
            ? { ...json.message, db: json.message.db === null ? null : json.message.db === LATEST ? "<latest>" : "<older>", api: json.message.api === LATEST ? "<latest>" : json.message.api }
            : undefined
        return { status: res.status, ...(json?.reason ? { reason: json.reason } : {}), ...(message ? { message } : {}) }
    }
    const tile = async (tenant: string, id: string) => {
        const res = await fetch(`${base}/v1/${tenant}/tiles/${id}/${Z}/${TILE_X}/${TILE_Y}.pbf`)
        if (!res.ok) { return { status: res.status, reason: ((await res.json().catch(() => null)) as any)?.reason ?? null } }
        const raw = Buffer.from(await res.arrayBuffer())
        const body = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw
        return { status: res.status, who: [...new Set(body.toString("latin1").match(/ts\[[^\]]*\]/g) ?? [])] }
    }

    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/versions`).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${allOutput}`) }
            await sleep(500)
        }

        out["04 before the server's migrate (only city-x gives 503)"] = {
            "create on city-x": await create("city-x", "golden-ts-x"),
            "create on city-z (v0 is outdated)": await create("city-z", "golden-ts-z"),
            "create on city-y": await create("city-y", "golden-ts-y"),
            "city-y tile": await tile("city-y", "golden-ts-y"),
        }

        out["05 tenant setup errors"] = {
            "no admin user (with system_role)": await cli("tenant", "setup", "city-x"),
            "admin user differs without system_role": await cli("tenant", "setup", "city-y", "--su-user", SU_USER),
            "default": await cli("tenant", "setup", "default"),
            "unknown tenant": await cli("tenant", "setup", "nope", "--su-user", SU_USER),
            "migrate --server without an admin user": await cli("migrate", "--tenant", "city-y", "--server"),
            "migrate --tenant with --all": await cli("migrate", "--tenant", "city-y", "--all"),
        }

        const xSetup = await cli("tenant", "setup", "city-x", "--su-user", SU_USER)
        const zMigrateNoSu = await cli("migrate", "--tenant", "city-z")
        const zMigrate = await cli("migrate", "--tenant", "city-z", "--su-user", SU_USER)
        // Until the running tile-server rechecks the version (RECHECK_MS in gateway/db_version.ts).
        await sleep(10_500)

        out["06 served after tenant setup city-x"] = {
            "tenant setup": xSetup,
            "schema owner": await schemaOwner(DB_A, SCHEMA),
            "cache schema owner": await schemaOwner(DB_A, `${SCHEMA}_cache`),
            "db_versions": await versionsOf(DB_A, SCHEMA),
            "create": await create("city-x", "golden-ts-x"),
            "tile (city-x's DB, connection user)": await tile("city-x", "golden-ts-x"),
        }

        out["07 an outdated v0 is brought up (city-z)"] = {
            "migrate without an admin user (a split setup is not run)": zMigrateNoSu,
            "migrate --tenant city-z --su-user": zMigrate,
            "db_versions": await versionsOf(DB_B, OLD_SCHEMA),
            "create": await create("city-z", "golden-ts-z"),
        }

        out["08 tenant list"] = await cli("tenant", "list")

        await sleep(300)
        out["09 startup log"] = normalize(allOutput).filter(l => /\[DB_VERSION\]/.test(l))
            .map(l => l.slice(l.indexOf("[DB_VERSION]"))).sort()
        const secrets = Object.fromEntries(Object.values(ROLES).filter(r => "password" in r).map(r => [r.name, (r as { password: string }).password]))
        out["10 no password printed"] = Object.entries(secrets)
            .filter(([, v]) => allOutput.includes(v) || JSON.stringify(out).includes(v)).map(([n]) => n)
    } finally {
        if (child.exitCode === null) {
            const exited = new Promise(resolve => child.once("exit", resolve))
            child.kill("SIGTERM")
            await exited
        }
    }

    // 11 tenant setup also prepares the privileges of roles and the render user. A servers.yaml with only city-w (so the output of other sections does not change).
    const W_SCHEMA = `${P}w`
    const cityW = (select: unknown) => ({ "city-w": {
        db: { ...conn, database: DB_A, user: ROLES.wApp.name, password: ROLES.wApp.password, system_schema: W_SCHEMA, system_role: ROLES.wOwner.name,
            render: { user: ROLES.wRender.name, password: ROLES.wRender.password } },
        auth: "none", role_mode: "ignore", render_select: select,
    } })
    await withDb(DB_A, c => c.query(`
        REVOKE CONNECT ON DATABASE ${pg.escapeIdentifier(DB_A)} FROM PUBLIC;
        CREATE TABLE ${DATA}.secret (id int PRIMARY KEY, geom geometry(Point, 4326));
        CREATE VIEW ${DATA}.v_secret WITH (security_invoker = true) AS SELECT * FROM ${DATA}.secret;
    `))
    const writeW = (select: unknown) => writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump(cityW(select)))
    const privileges = () => withDb(DB_A, async c => (await c.query(`
        SELECT
            (SELECT rolpassword LIKE 'SCRAM-SHA-256$%' FROM pg_catalog.pg_authid WHERE rolname = $1) AS app_scram,
            (SELECT rolpassword LIKE 'SCRAM-SHA-256$%' FROM pg_catalog.pg_authid WHERE rolname = $2) AS render_scram,
            (SELECT rolsuper OR rolcreaterole OR rolcreatedb FROM pg_catalog.pg_roles WHERE rolname = $2) AS render_strong,
            has_database_privilege($1, current_database(), 'CONNECT') AS app_connect,
            has_database_privilege($2, current_database(), 'CONNECT') AS render_connect,
            has_schema_privilege($2, $3, 'CREATE') AS render_cache_create,
            has_table_privilege($2, $4, 'SELECT') AS render_secret,
            has_table_privilege($2, $5, 'SELECT') AS render_view,
            pg_has_role($1, $2, 'SET') AS app_can_set_render,
            pg_has_role($1, $2, 'USAGE') AS app_inherits_render
    `, [ROLES.wApp.name, ROLES.wRender.name, `${W_SCHEMA}_cache`, `${DATA}.secret`, `${DATA}.v_secret`])).rows[0])
    const login = async (r: { name: string, password: string }) => {
        const c = new pg.Client({ ...conn, database: DB_A, user: r.name, password: r.password })
        try { await c.connect(); return "ok" } catch (e) { return (e as Error).message } finally { await c.end().catch(() => {}) }
    }
    const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map(k => [k, o[k]]))

    const { render: _render, ...dbNoRender } = cityW([])["city-w"].db
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({ "city-w": { ...cityW([`${DATA}.secret`])["city-w"], db: dbNoRender } }))
    const noRender = await cli("tenant", "list")
    writeW([`${DATA}.secret`, "secret"])
    const badName = await cli("tenant", "list")
    writeW([`${DATA}.secret`, `${DATA}.nope`])
    const missingSetup = await cli("tenant", "setup", "city-w", "--su-user", SU_USER)
    const afterMissing = await withDb(DB_A, async c => (await c.query("SELECT count(*)::int AS n FROM pg_catalog.pg_roles WHERE rolname = ANY ($1)", [[ROLES.wApp.name, ROLES.wOwner.name, ROLES.wRender.name]])).rows[0].n)
    writeW([`${DATA}.secret`, `${DATA}.v_secret`])
    const wSetup = await cli("tenant", "setup", "city-w", "--su-user", SU_USER)
    const afterSetup = await privileges()
    const logins = { app: await login(ROLES.wApp), render: await login(ROLES.wRender) }
    // When a user recreates a table, the GRANT is lost -> restore it with tenant grant.
    await withDb(DB_A, c => c.query(`DROP VIEW ${DATA}.v_secret; DROP TABLE ${DATA}.secret;
        CREATE TABLE ${DATA}.secret (id int PRIMARY KEY, geom geometry(Point, 4326));
        CREATE VIEW ${DATA}.v_secret WITH (security_invoker = true) AS SELECT * FROM ${DATA}.secret;`))
    const afterRecreate = await privileges()
    const grantNoSu = await cli("tenant", "grant", "city-w")
    const wGrant = await cli("tenant", "grant", "city-w", "--su-user", SU_USER)
    const afterGrant = await privileges()
    // A second setup gives LOGIN and the servers.yaml password again to existing roles too (before, it did not change them).
    // Imitate roles created by hand with CREATE ROLE after a restore (NOLOGIN by default): make both the connection user and the render user NOLOGIN, then run.
    await admin.query(`ALTER ROLE ${pg.escapeIdentifier(ROLES.wApp.name)} NOLOGIN; ALTER ROLE ${pg.escapeIdentifier(ROLES.wRender.name)} NOLOGIN`)
    const nologin = { app: await login(ROLES.wApp), render: await login(ROLES.wRender) }
    const changed = { app: { ...ROLES.wApp, password: "golden-ts-changed-6" }, render: { ...ROLES.wRender, password: "golden-ts-changed-7" } }
    const writeChanged = (extra: Record<string, unknown> = {}) => writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({ "city-w": {
        ...cityW([`${DATA}.secret`])["city-w"],
        db: { ...cityW([])["city-w"].db, password: changed.app.password, render: { user: ROLES.wRender.name, password: changed.render.password }, ...extra },
    } }))
    writeChanged()
    const wSetup2 = await cli("tenant", "setup", "city-w", "--su-user", SU_USER)
    const loginsAfter2 = {
        "connection user (new password)": await login(changed.app), "connection user (previous password)": await login(ROLES.wApp),
        "render user (new password)": await login(changed.render), "render user (previous password)": await login(ROLES.wRender),
    }
    // If the connection user is a powerful role (here CREATEROLE), it stops without giving LOGIN or a password again (a typo in the user of servers.yaml).
    await admin.query(`ALTER ROLE ${pg.escapeIdentifier(ROLES.wApp.name)} CREATEROLE`)
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({ "city-w": { ...cityW([`${DATA}.secret`])["city-w"], db: { ...cityW([])["city-w"].db, password: "golden-ts-changed-8" } } }))
    const strongUser = await cli("tenant", "setup", "city-w", "--su-user", SU_USER)
    const strongUserLogin = await login(changed.app)
    await admin.query(`ALTER ROLE ${pg.escapeIdentifier(ROLES.wApp.name)} NOCREATEROLE`)
    // If another tenant (city-v) writes the same connection user of the same cluster with a different password, it stops without redoing it (the other tenant would stop connecting).
    // config check only reports it.
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({
        "city-w": { ...cityW([`${DATA}.secret`])["city-w"], db: { ...cityW([])["city-w"].db, password: "golden-ts-changed-9" } },
        "city-v": { db: { ...conn, database: DB_A, user: ROLES.wApp.name, password: changed.app.password, system_schema: `${P}v` }, auth: "none" },
    }))
    const conflictCheck = await cli("config", "check")
    const conflictSetup = await cli("tenant", "setup", "city-w", "--su-user", SU_USER)
    const conflictLogin = await login(changed.app)
    // Even if a powerful role (here the admin user, a superuser) is mistakenly written as the render user, that role is not granted to the connection user.
    writeFileSync(path.join(configDir, "servers.yaml"), yaml.dump({ "city-w": { ...cityW([`${DATA}.secret`])["city-w"], db: { ...cityW([])["city-w"].db, render: { user: SU_USER } } } }))
    const strongGrant = await cli("tenant", "grant", "city-w", "--su-user", SU_USER)
    const strongMember = await withDb(DB_A, async c => (await c.query("SELECT pg_has_role($1, $2, 'MEMBER') AS m", [ROLES.wApp.name, SU_USER])).rows[0].m)
    out["11 tenant setup covers roles and the render user's privileges"] = {
        "render_select without db.render": noRender.stdout.filter(l => l.includes("render_select")),
        "render_select name format": badName.stdout.filter(l => l.includes("render_select")),
        "missing table (nothing is created)": { code: missingSetup.code, stderr: missingSetup.stderr.filter(l => l.includes("[Setup] failed")), "roles created": afterMissing },
        "tenant setup": { code: wSetup.code, stdout: wSetup.stdout.filter(l => /^\[Setup\]/.test(l) && !/version:/.test(l)), stderr: wSetup.stderr },
        "after setup": afterSetup,
        "login": logins,
        "after recreation (SELECT is gone)": pick(afterRecreate, ["render_secret", "render_view"]),
        "tenant grant without an admin user": { code: grantNoSu.code, stderr: grantNoSu.stderr.slice(0, 1) },
        "tenant grant": { code: wGrant.code, stdout: wGrant.stdout, stderr: wGrant.stderr },
        "after grant": pick(afterGrant, ["render_secret", "render_view", "render_cache_create", "app_can_set_render", "app_inherits_render"]),
        "login after NOLOGIN": nologin,
        "second setup (LOGIN and password are set again)": {
            code: wSetup2.code, stdout: wSetup2.stdout.filter(l => /^\[Setup\] (as |render user)/.test(l)), stderr: wSetup2.stderr, "login": loginsAfter2,
        },
        "connection user is a strong role": {
            code: strongUser.code, stderr: strongUser.stderr.filter(l => l.includes("[Setup] failed")), "password not changed (logs in with the previous setup's password)": strongUserLogin,
        },
        "another tenant uses the same connection user with a different password": {
            "config check": conflictCheck.stdout.filter(l => l.includes("different password")),
            code: conflictSetup.code, stderr: conflictSetup.stderr.filter(l => l.includes("[Setup] failed")), "password not changed": conflictLogin,
        },
        "render user is a strong role": { code: strongGrant.code, "stopped": strongGrant.stderr.some(l => l.includes("db_render_user_not_allowed")), "not passed to the connection user": !strongMember },
        "no password printed": [ROLES.wApp.password, ROLES.wRender.password, changed.app.password, changed.render.password, "golden-ts-changed-8", "golden-ts-changed-9"]
            .filter(v => [missingSetup, wSetup, wGrant, wSetup2, strongUser, conflictCheck, conflictSetup].some(r => JSON.stringify(r).includes(v))),
    }

    // 12 Write a PEM directly in db.ssl.ca of servers.yaml. Connect city-x (prepared in 06) through the TLS relay.
    const certDir = path.join(tmp, "certs")
    mkdirSync(certDir)
    const CN = "golden-pg.local"
    const makeCert = (name: string, cn: string) => {
        execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", `/CN=${cn}`,
            "-keyout", path.join(certDir, `${name}.key`), "-out", path.join(certDir, `${name}.pem`)], { stdio: "ignore" })
        return { key: readFileSync(path.join(certDir, `${name}.key`)), cert: readFileSync(path.join(certDir, `${name}.pem`), "utf-8") }
    }
    const server = makeCert("server", CN)
    const other = makeCert("other", "golden-other.local")
    let tlsSessions = 0
    const sockets = new Set<Socket>()
    const relay: Server = createServer(sock => {
        sockets.add(sock)
        sock.on("close", () => sockets.delete(sock))
        sock.on("error", () => {})
        sock.once("data", (head: Buffer) => {
            // Disconnect unless it is an SSLRequest (length 8, code 80877103), so a plaintext connection is never allowed.
            if (head.length !== 8 || head.readInt32BE(4) !== 80877103) { sock.destroy(); return }
            sock.write("S")
            const secure = new TLSSocket(sock, { isServer: true, key: server.key, cert: server.cert })
            secure.on("error", () => {})
            secure.once("secure", () => {
                tlsSessions++
                const up = netConnect(conn.port, conn.host)
                sockets.add(up)
                up.on("close", () => { sockets.delete(up); secure.destroy() })
                up.on("error", () => secure.destroy())
                secure.on("close", () => up.destroy())
                secure.pipe(up).pipe(secure)
            })
        })
    })
    await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", () => resolve()))
    const relayPort = (relay.address() as { port: number }).port
    // Write in the same shape as by hand (a `ca: |` block). Do not use yaml.dump.
    const writeTls = (ssl: { ca?: string, servername?: string }) => {
        const indent = (pem: string) => pem.trimEnd().split("\n").map(l => `        ${l}`).join("\n")
        const x = SERVERS["city-x"].db
        writeFileSync(path.join(configDir, "servers.yaml"), [
            "city-x:", "  auth: none", "  db:",
            `    host: 127.0.0.1`, `    port: ${relayPort}`, `    database: ${x.database}`, `    user: ${x.user}`, `    password: ${x.password}`,
            `    system_schema: ${x.system_schema}`, `    system_role: ${x.system_role}`, "    ssl:",
            ...(ssl.servername ? [`      servername: ${ssl.servername}`] : []),
            ...(ssl.ca ? ["      ca: |", indent(ssl.ca)] : []), "",
        ].join("\n"))
    }
    const tlsList = async () => {
        const before = tlsSessions
        const r = await cli("tenant", "list")
        // Drop the hint that changes with the Node version ("; if the root CA is installed locally, ...").
        return { "connected over TLS": tlsSessions > before, "output": r.stdout.map(l => l.replaceAll(`127.0.0.1:${relayPort}`, "<relay>").replace(/; if the root CA [^)]*\)/, ")")) }
    }
    try {
        writeTls({ ca: server.cert, servername: CN })
        const ok = await tlsList()
        writeTls({ ca: server.cert })
        const noServername = await tlsList()
        writeTls({ ca: other.cert, servername: CN })
        const otherCa = await tlsList()
        out["12 PEM written directly in ssl.ca"] = {
            "correct CA and servername": ok,
            "no servername (connecting by IP does not match the CN)": noServername,
            "another CA": otherCa,
        }
    } finally {
        for (const s of sockets) { s.destroy() }
        await new Promise<void>(resolve => relay.close(() => resolve()))
    }

    if (process.env.GOLDEN_TS_LOG) { console.log(allOutput) }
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
