// Golden test for overlapping rebuilds, PATCH, delete and DB switches in tile-server.
// Starts the real tile-server (tile-server/src/app.ts) as a child process with Redis (GOLDEN_TILE_REDIS_URL; default redis://localhost:6381/13; FLUSHDB at the start and end)
// and calls its HTTP API directly (same shape as tile_db_switch.ts). Slow SQL is made with a function that does pg_sleep per row.
//
// Fixtures (names start with golden_tr_; removed before and after)
// - Owner role golden_tr_owner, app user golden_tr_app (a member of it), schema golden_tr_tile (split setup; created by the migration CLI).
// - Data schema golden_tr_data (a table of points and a slow function), and golden_tr_reader, the role used as pg_role (golden_tr_app is a member).
// - golden_tr_next (a separate database to switch to; PUT /setup initialize creates the tile-server schema there).
//
// What it checks
// - A settings-only PATCH waits for a concurrent sync PATCH to finish and then writes (it must not write back the old value the sync PATCH read and erase the new one).
// - Between PATCHes, a later PATCH does not erase the pg_role set by an earlier one.
// - A delete during a sync rebuild waits for the rebuild to finish before deleting (no generation rows or cache tables are left behind).
// - A DB switch empties the queue, and a job running at the moment of the switch does not rewrite the row with the same id in the new DB.
// - When POST /layers with the same content (no layer_id, so it is a content hash) overlap, the later one does not fail on a duplicate primary key; it returns 409 with the row the first one created.
// - While another refresh holds the lock, a direct bump goes through without returning 409 refresh_in_progress (a direct bump does not take the advisory lock at all).
//
//   cd api && npx tsx test/golden/tile_races.ts

import { spawn } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { Redis } from "ioredis"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const API_DIR = path.resolve(HERE, "../..")
const TILE_DIR = path.resolve(API_DIR, "../tile-server")
const GOLDEN_PATH = path.join(HERE, "tile_races.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_TILE_REDIS_URL ?? "redis://localhost:6381/13")

const P = "golden_tr_"
const OWNER = `${P}owner`
const OWNER2 = `${P}owner2`
const APP = `${P}app`
const READER = `${P}reader`
const SCHEMA = `${P}tile`
const DATA = `${P}data`
const NEXT_DB = `${P}next`
const KEY = "golden-tile-key-tr"
const PASSWORD = "golden-tr-pass-1"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-tr-"))
const configDir = path.join(tmp, "config")
const cacheDir = path.join(tmp, "cache")
mkdirSync(configDir)
mkdirSync(cacheDir)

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
const redis = new Redis({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) })

const cleanup = async () => {
    await admin.query(`DROP DATABASE IF EXISTS ${NEXT_DB} WITH (FORCE)`)
    for (const schema of [SCHEMA, `${SCHEMA}_cache`, DATA]) {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(schema)} CASCADE`)
    }
    for (const role of [READER, APP, OWNER, OWNER2]) {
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
    const prepared = await PrepareOwnerRole(admin, { role: OWNER, schema: SCHEMA, user: APP, createUserPassword: PASSWORD })
    await admin.query(prepared.ok ? "COMMIT" : "ROLLBACK")
    if (!prepared.ok) { throw new Error(`PrepareOwnerRole: ${prepared.reason}`) }
    const pgpass = path.join(tmp, "pgpass")
    const esc = (v: string) => v.replace(/\\/g, "\\\\").replace(/:/g, "\\:")
    writeFileSync(pgpass, ["*", conn.port, "*", SU_USER, decodeURIComponent(su.password)].map(v => v === "*" ? v : esc(String(v))).join(":") + "\n", { mode: 0o600 })
    const env: NodeJS.ProcessEnv = { ...process.env, CONFIG_DIR: configDir, PGPASSFILE: pgpass, FORCE_COLOR: "0", NO_COLOR: "1" }
    delete env.PGPASSWORD
    const r = await new Promise<number | null>(resolve => {
        const child = spawn("npx", ["tsx", "src/migrate.ts", "--su-user", SU_USER], { cwd: TILE_DIR, env, stdio: "ignore" })
        child.on("exit", resolve)
    })
    if (r !== 0) { throw new Error(`tile migrate exited ${r}`) }
}

const SETUP_SQL = `
CREATE ROLE ${READER} NOLOGIN;
GRANT ${READER} TO ${APP};
CREATE SCHEMA ${DATA};
CREATE TABLE ${DATA}.pts (id int PRIMARY KEY, geom geometry(Point, 4326));
INSERT INTO ${DATA}.pts SELECT g, ST_SetSRID(ST_MakePoint(139 + g * 0.01, 35), 4326) FROM generate_series(1, 5) g;
-- waits s seconds per row (slows the CTAS of the rebuild)
CREATE FUNCTION ${DATA}.slow(s float8) RETURNS boolean LANGUAGE sql VOLATILE AS $$ SELECT true FROM pg_catalog.pg_sleep(s) $$;
GRANT USAGE ON SCHEMA ${DATA} TO ${APP}, ${READER};
GRANT SELECT ON ${DATA}.pts TO ${APP}, ${READER};
GRANT EXECUTE ON FUNCTION ${DATA}.slow(float8) TO ${APP}, ${READER};
`
/** SQL for a layer that waits sec seconds per row (5 rows). */
const slowSql = (sec: number, extra = "") => `SELECT id, geom${extra} FROM ${DATA}.pts WHERE ${DATA}.slow(${sec})`
const FAST_SQL = `SELECT id, geom FROM ${DATA}.pts`

const run = async () => {
    await cleanup()
    await redis.flushdb()
    await admin.query(`CREATE DATABASE ${NEXT_DB}`)
    writeFileSync(path.join(configDir, "db.yaml"), yaml.dump({
        ...conn, user: APP, password: PASSWORD, system_schema: SCHEMA, system_prefix: "", system_role: OWNER,
    }))
    writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
    await createTileSchema()
    await admin.query(SETUP_SQL)
    // pg_role needs CREATE on the dedicated schema of the cache tables.
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${pg.escapeIdentifier(`${SCHEMA}_cache`)} TO ${READER}`)

    const port = await freePort()
    const child = spawn("tsx", ["src/app.ts"], {
        cwd: TILE_DIR,
        env: { ...process.env, CONFIG_DIR: configDir, LOCAL_CACHE_DIR: cacheDir, TILE_PORT: String(port), TILE_SERVER_API_KEY: KEY, DATABASE_URL: "", REDIS_URL: "", FORCE_COLOR: "0" },
        stdio: ["ignore", "pipe", "pipe"],
    })
    let output = ""
    child.stdout.on("data", c => { output += c })
    child.stderr.on("data", c => { output += c })
    const base = `http://127.0.0.1:${port}`
    const call = async (method: string, urlPath: string, body?: unknown) => {
        const res = await fetch(`${base}${urlPath}`, {
            method,
            headers: { Authorization: `Bearer ${KEY}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        const json = await res.json().catch(() => null) as any
        return { status: res.status, reason: json?.reason ?? null, row: json?.rows?.[0] ?? null }
    }
    const layerRow = async (id: string) => (await call("GET", `/layers?ids=${id}`)).row
    const create = async (id: string, sql: string, extra: Record<string, unknown> = {}) =>
        (await call("POST", "/layers", { layer_id: id, sql, geom_column: "geom", cache_mode: "cache", mode: "sync", ...extra })).status
    const tileRows = async (db: pg.Client, sql: string, values: unknown[] = []) => (await db.query(sql, values)).rows

    const out: Record<string, unknown> = {}
    try {
        for (let i = 0; i < 120; i++) {
            if (await fetch(`${base}/connection`, { headers: { Authorization: `Bearer ${KEY}` } }).then(r => r.ok, () => false)) { break }
            if (child.exitCode !== null) { throw new Error(`tile-server exited: ${output}`) }
            await sleep(500)
        }

        // ---- 1. A settings-only PATCH and a sync PATCH ----
        {
            const id = "golden-tr-settings"
            const created = await create(id, FAST_SQL)
            const slow = call("PATCH", `/layers/${id}`, { sql: slowSql(0.4), mode: "sync" })
            await sleep(500)
            const settings = call("PATCH", `/layers/${id}`, { auto_seed_max_zoom: false })
            const [slowRes, settingsRes] = await Promise.all([slow, settings])
            const row = await layerRow(id)
            out["01 a settings-only PATCH is written after the synchronous PATCH"] = {
                "create": created,
                "synchronous PATCH": slowRes.status,
                "settings-only PATCH": settingsRes.status,
                "the setting is kept": row?.auto_seed_max_zoom,
            }
        }

        // ---- 2. Between PATCHes, pg_role is not erased ----
        {
            const id = "golden-tr-role"
            const created = await create(id, FAST_SQL)
            const withRole = call("PATCH", `/layers/${id}`, { sql: slowSql(0.4), pg_role: READER, mode: "sync" })
            await sleep(500)
            const other = call("PATCH", `/layers/${id}`, { style: { version: 8, sources: {}, layers: [] }, mode: "sync" })
            const [a, b] = await Promise.all([withRole, other])
            const mc = await tileRows(admin, `SELECT pg_role, style FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [id])
            out["02 one PATCH does not erase the pg_role of another"] = {
                "create": created,
                "PATCH that sets pg_role": [a.status, a.reason],
                "later PATCH": b.status,
                "both pg_role and style remain": mc[0] ?? null,
            }
        }

        // ---- 3. Delete during a sync rebuild ----
        {
            const id = "golden-tr-delete"
            const created = await create(id, slowSql(0.4))
            // Delete during a sync refresh (5 rows x 0.4 seconds).
            const refresh = call("POST", `/layers/${id}/refresh`, { mode: "sync" })
            await sleep(500)
            const deleted = call("DELETE", `/layers/${id}`)
            const [r, d] = await Promise.all([refresh, deleted])
            await sleep(500)
            const left = await tileRows(admin, `SELECT
                (SELECT count(*)::int FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1) AS generations,
                (SELECT count(*)::int FROM ${SCHEMA}.map_configs WHERE layer_id = $1 AND deleted_at IS NULL) AS live_configs`, [id])
            out["03 delete during a synchronous rebuild"] = {
                "create": created,
                "refresh": r.status,
                "delete": d.status,
                "generation rows: no rows are left undeleted": left[0],
                "GET /layers": await layerRow(id),
            }
        }

        // ---- 3b. A job waiting while a later generation finished first ----
        {
            const blocker = "golden-tr-blocker"
            const id = "golden-tr-late"
            const idDirect = "golden-tr-late-direct"
            const created = [await create(blocker, FAST_SQL), await create(id, FAST_SQL), await create(idDirect, FAST_SQL)]
            const generations = (layerId: string) => tileRows(admin,
                `SELECT generation, status, effective_strategy, cache_table_name IS NOT NULL AS has_table
                 FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 ORDER BY generation`, [layerId])
            const buster = async (layerId: string) => Number((await tileRows(admin, `SELECT cache_buster FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [layerId]))[0]?.cache_buster)
            const before = [await buster(id), await buster(idDirect)]
            // Block the rebuild worker (one job at a time) with a rebuild of another layer (5 rows x 0.6 seconds), and queue an async refresh with a bump behind it.
            const block = await call("PATCH", `/layers/${blocker}`, { sql: slowSql(0.6), mode: "async" })
            const queued = [
                await call("POST", `/layers/${id}/refresh`, { mode: "async", bump_cache_buster: true }),
                await call("POST", `/layers/${idDirect}/refresh`, { mode: "async", bump_cache_buster: true }),
            ]
            // While it waits, a sync PATCH (a later generation) finishes first. One of them is switched to direct.
            const patched = [
                await call("PATCH", `/layers/${id}`, { sql: `${FAST_SQL} WHERE id > 0`, mode: "sync" }),
                await call("PATCH", `/layers/${idDirect}`, { cache_mode: "direct", mode: "sync" }),
            ]
            const waiting = (await generations(id)).some(g => g.status === "building") && (await generations(idDirect)).some(g => g.status === "building")
            for (let i = 0; i < 60; i++) {
                const building = (await tileRows(admin, `SELECT count(*)::int AS n FROM ${SCHEMA}.materialized_queries WHERE layer_id = ANY ($1) AND status = 'building'`, [[blocker, id, idDirect]]))[0].n
                if (!building) { break }
                await sleep(500)
            }
            out["03b a job whose later generation finished first while waiting does not build"] = {
                "create": created,
                "PATCH that blocks the worker, asynchronous refresh": [block.status, ...queued.map(q => q.status)],
                "synchronous PATCH": patched.map(p => p.status),
                "when the synchronous PATCH finished, the job was still waiting": waiting,
                "generations (the later generation stays active; the waiting generation does not create a table)": await generations(id),
                "generations (a layer switched to direct stays direct)": await generations(idDirect),
                "bumps are carried over (increase of cache_buster)": [await buster(id) - before[0], await buster(idDirect) - before[1]],
            }
        }

        // ---- 3c. A refresh after a later generation finished does not ride on the waiting job of an earlier generation ----
        {
            const blocker = "golden-tr-blocker2"
            const id = "golden-tr-merge"
            const idDirect = "golden-tr-merge-direct"
            const created = [await create(blocker, FAST_SQL), await create(id, FAST_SQL), await create(idDirect, FAST_SQL)]
            const generations = (layerId: string) => tileRows(admin,
                `SELECT generation, status, effective_strategy, cache_table_name IS NOT NULL AS has_table
                 FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 ORDER BY generation`, [layerId])
            const buster = async (layerId: string) => Number((await tileRows(admin, `SELECT cache_buster FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [layerId]))[0]?.cache_buster)
            const before = [await buster(id), await buster(idDirect)]
            // Same layout as 3b: block the worker, and while an async refresh with a bump waits, a sync PATCH (a later generation) finishes first.
            const block = await call("PATCH", `/layers/${blocker}`, { sql: slowSql(0.6), mode: "async" })
            const queued = [
                await call("POST", `/layers/${id}/refresh`, { mode: "async", bump_cache_buster: true }),
                await call("POST", `/layers/${idDirect}/refresh`, { mode: "async", bump_cache_buster: true }),
            ]
            const patched = [
                await call("PATCH", `/layers/${id}`, { sql: `${FAST_SQL} WHERE id > 0`, mode: "sync" }),
                await call("PATCH", `/layers/${idDirect}`, { cache_mode: "direct", mode: "sync" }),
            ]
            // Then the data changes and another refresh is requested (before the fix it rode on the waiting job, which ended without building, so the added row did not reach the cache table).
            await admin.query(`INSERT INTO ${DATA}.pts VALUES (6, ST_SetSRID(ST_MakePoint(139.06, 35), 4326))`)
            const again = [
                await call("POST", `/layers/${id}/refresh`, { mode: "async", bump_cache_buster: true }),
                await call("POST", `/layers/${idDirect}/refresh`, { mode: "async", bump_cache_buster: true }),
            ]
            const afterAgain = [await generations(id), await generations(idDirect)]
            for (let i = 0; i < 60; i++) {
                const building = (await tileRows(admin, `SELECT count(*)::int AS n FROM ${SCHEMA}.materialized_queries WHERE layer_id = ANY ($1) AND status = 'building'`, [[blocker, id, idDirect]]))[0].n
                if (!building) { break }
                await sleep(500)
            }
            const active = (await tileRows(admin, `SELECT cache_table_schema, cache_table_name FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 AND status = 'active'`, [id]))[0]
            const cachedRows = active?.cache_table_name
                ? (await tileRows(admin, `SELECT count(*)::int AS n FROM ${pg.escapeIdentifier(active.cache_table_schema)}.${pg.escapeIdentifier(active.cache_table_name)}`))[0].n
                : null
            out["03c a refresh after the later generation finished does not piggyback on the waiting earlier generation's job"] = {
                "create": created,
                "PATCH that blocks the worker, asynchronous refresh": [block.status, ...queued.map(q => q.status)],
                "synchronous PATCH": patched.map(p => p.status),
                "asynchronous refresh after adding data": again.map(a => a.status),
                "generations right after the request (cache queues a new generation)": afterAgain[0],
                "generations right after the request (direct does not queue one)": afterAgain[1],
                "generations (the new generation is active; the waiting generation does not create a table)": await generations(id),
                "row count of the cache table (the added rows are included = 6)": cachedRows,
                "generations (a layer switched to direct stays direct)": await generations(idDirect),
                "increase of cache_buster": [await buster(id) - before[0], await buster(idDirect) - before[1]],
            }
            // Do not change the number of rows of the slow SQL in the later sections.
            await admin.query(`DELETE FROM ${DATA}.pts WHERE id = 6`)
        }

        // ---- 3d. A job that another refresh rode on re-queues the new generation even if a later generation finished first ----
        {
            const blocker = "golden-tr-blocker3"
            const id = "golden-tr-merged"
            const idDirect = "golden-tr-merged-direct"
            const created = [await create(blocker, FAST_SQL), await create(id, FAST_SQL), await create(idDirect, FAST_SQL)]
            const generations = (layerId: string) => tileRows(admin,
                `SELECT generation, status, effective_strategy, cache_table_name IS NOT NULL AS has_table
                 FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 ORDER BY generation`, [layerId])
            const buster = async (layerId: string) => Number((await tileRows(admin, `SELECT cache_buster FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [layerId]))[0]?.cache_buster)
            const before = [await buster(id), await buster(idDirect)]
            const block = await call("PATCH", `/layers/${blocker}`, { sql: slowSql(0.6), mode: "async" })
            // Another async refresh rides on the waiting job (the generation does not increase). Then a sync PATCH (a later generation) finishes first.
            const queued: number[] = []
            for (const layerId of [id, idDirect]) {
                queued.push((await call("POST", `/layers/${layerId}/refresh`, { mode: "async", bump_cache_buster: true })).status)
                queued.push((await call("POST", `/layers/${layerId}/refresh`, { mode: "async", bump_cache_buster: true })).status)
            }
            const afterMerge = (await generations(id)).length
            const patched = [
                await call("PATCH", `/layers/${id}`, { sql: `${FAST_SQL} WHERE id > 0`, mode: "sync" }),
                await call("PATCH", `/layers/${idDirect}`, { cache_mode: "direct", mode: "sync" }),
            ]
            for (let i = 0; i < 60; i++) {
                const building = (await tileRows(admin, `SELECT count(*)::int AS n FROM ${SCHEMA}.materialized_queries WHERE layer_id = ANY ($1) AND status = 'building'`, [[blocker, id, idDirect]]))[0].n
                if (!building) { break }
                await sleep(500)
            }
            out["03d a job that a refresh piggybacked on queues a new generation again even if the later generation finished first"] = {
                "create": created,
                "PATCH that blocks the worker, asynchronous refresh (twice each)": [block.status, ...queued],
                "number of generations after piggybacking (the second is not queued = 2)": afterMerge,
                "synchronous PATCH": patched.map(p => p.status),
                "generations (the waiting generation is not built; a new generation is queued again and becomes active)": await generations(id),
                "generations (a layer switched to direct is not queued again)": await generations(idDirect),
                "increase of cache_buster": [await buster(id) - before[0], await buster(idDirect) - before[1]],
            }
        }

        // ---- 3e. POST /layers with the same content overlap (before the fix, the later one failed with 422 sql_execution_error on a duplicate map_configs_pkey) ----
        {
            // No layer_id (a content hash). Send the later one while the first is in the middle of a sync rebuild (5 rows x 0.4 seconds):
            // the later one sees "not found" on UPDATE and goes on to INSERT, then waits for the first one's COMMIT and hits a duplicate.
            const sql = slowSql(0.4, ", 'golden-tr-same' AS tag")
            const post = async () => {
                const res = await fetch(`${base}/layers`, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
                    body: JSON.stringify({ sql, geom_column: "geom", cache_mode: "cache", mode: "sync" }),
                })
                return { status: res.status, json: await res.json().catch(() => null) as any }
            }
            const first = post()
            await sleep(500)
            const second = post()
            const [a, b] = await Promise.all([first, second])
            const firstId = a.json?.rows?.[0]?.layer_id ?? null
            const secondRow = b.json?.detail ?? b.json?.rows?.[0] ?? null
            const configs = await tileRows(admin, `SELECT count(*)::int AS n FROM ${SCHEMA}.map_configs WHERE sql_text = $1`, [sql])
            out["03e when POST /layers with the same contents overlap, the later one returns 409 with the row of the earlier one"] = {
                "earlier one": a.status,
                "later one": [b.status, b.json?.reason ?? null],
                "the later row has the same layer_id as the earlier one": !!firstId && secondRow?.layer_id === firstId,
                "status of the later row": secondRow?.status ?? null,
                "one row in map_configs": configs[0]?.n,
            }
        }

        // ---- 3f. A direct bump goes through while another refresh holds the lock (before the fix it returned 409 refresh_in_progress) ----
        {
            // When POST /layers with the same SQL arrive at the same time, both return 409 and go on to the bump, and the later one could not take the lock.
            // The direct lock is momentary, so another connection takes the same refresh lock as RefreshLayer to overlap (no advisory_lock_class; prefix is "").
            const idDirect = "golden-tr-bump-direct"
            const idCache = "golden-tr-bump-cache"
            const created = [
                await create(idDirect, FAST_SQL, { cache_mode: "direct" }),
                await create(idCache, FAST_SQL),
            ]
            const buster = async (layerId: string) => Number((await tileRows(admin, `SELECT cache_buster FROM ${SCHEMA}.map_configs WHERE layer_id = $1`, [layerId]))[0]?.cache_buster)
            const before = [await buster(idDirect), await buster(idCache)]
            const holder = new pg.Client({ connectionString: SUPERUSER_URL })
            await holder.connect()
            const hold = (id: string) => holder.query("SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext($1::text), pg_catalog.hashtext($2::text))", [`kazamap:${SCHEMA}:`, `refresh:${id}`])
            try {
                await hold(idDirect)
                await hold(idCache)
                const results = await Promise.all([
                    call("POST", `/layers/${idDirect}/refresh`, { bump_cache_buster: true }),
                    call("POST", `/layers/${idDirect}/refresh`, { bump_cache_buster: true, mode: "async" }),
                    call("POST", `/layers/${idDirect}/refresh`, {}),
                    call("POST", `/layers/${idCache}/refresh`, { bump_cache_buster: true }),
                ])
                out["03f a direct bump goes through even while the lock is held"] = {
                    "create (direct, cache)": created,
                    "direct bump (synchronous, asynchronous)": results.slice(0, 2).map(r => r.status),
                    "increase of cache_buster of the row after the direct bumps (2)": await buster(idDirect) - before[0],
                    "no direct bump (still 409)": [results[2].status, results[2].reason],
                    "cache bump (it is a rebuild, so still 409 refresh_in_progress)": [results[3].status, results[3].reason],
                    "cache_buster of cache does not go up": await buster(idCache) - before[1],
                }
            } finally {
                await holder.end()
            }
        }

        // ---- 4. A job running at the moment of the DB switch ----
        {
            const id = "golden-tr-switch"
            const created = await create(id, FAST_SQL)
            // Queue an async rebuild (5 rows x 2 seconds) and switch to another DB after it starts running.
            const queued = await call("PATCH", `/layers/${id}`, { sql: slowSql(2), mode: "async" })
            const job = (await tileRows(admin, `SELECT id, generation FROM ${SCHEMA}.materialized_queries WHERE layer_id = $1 AND status = 'building' ORDER BY generation DESC LIMIT 1`, [id]))[0]
            await sleep(2500)
            const before = (await tileRows(admin, "SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE query LIKE '%golden_tr_data.slow(2)%' AND state = 'active' AND pid <> pg_backend_pid()"))[0].n
            const switched = await call("PUT", "/setup", {
                db: { host: conn.host, port: conn.port, database: NEXT_DB, user: APP, password: PASSWORD, su_user: SU_USER, su_password: decodeURIComponent(su.password), system_role: OWNER2 },
                initialize: true,
            })
            const queueKeys = (await redis.keys("bull:layer-build:*")).length
            // In the new DB, put a layer with the same id as in the old DB and a generation row that is being built (the job must not rewrite them).
            const nextUrl = new URL(SUPERUSER_URL)
            nextUrl.pathname = `/${NEXT_DB}`
            const next = new pg.Client({ connectionString: nextUrl.toString() })
            await next.connect()
            try {
                const mc = (await tileRows(admin, `SELECT row_to_json(m) AS r FROM ${SCHEMA}.map_configs m WHERE layer_id = $1`, [id]))[0].r
                const mq = (await tileRows(admin, `SELECT row_to_json(q) AS r FROM ${SCHEMA}.materialized_queries q WHERE id = $1`, [job.id]))[0].r
                await next.query(`INSERT INTO ${SCHEMA}.map_configs OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_record(NULL::${SCHEMA}.map_configs, $1::json)`, [mc])
                await next.query(`INSERT INTO ${SCHEMA}.materialized_queries OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_record(NULL::${SCHEMA}.materialized_queries, $1::json)`, [{ ...mq, status: "building" }])
                const snapshot = async () => (await tileRows(next,
                    `SELECT q.status, q.updated_at::text AS updated_at, q.cache_table_name, m.cache_buster, m.last_build_failed_at
                     FROM ${SCHEMA}.materialized_queries q JOIN ${SCHEMA}.map_configs m USING (layer_id) WHERE q.id = $1`, [job.id]))[0]
                const placed = await snapshot()
                // Wait until the old DB's job (CTAS) finishes.
                for (let i = 0; i < 60; i++) {
                    const active = (await tileRows(admin, "SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE query LIKE '%golden_tr_data.slow(2)%' AND state = 'active' AND pid <> pg_backend_pid()"))[0].n
                    if (!active) { break }
                    await sleep(500)
                }
                await sleep(3000)
                const after = await snapshot()
                out["04 a job that was running at the moment of the switch"] = {
                    "create": created,
                    "asynchronous PATCH": queued.status,
                    "a job was running before the switch": before > 0,
                    "PUT /setup (initialize)": switched.status,
                    "the queue is empty": queueKeys,
                    "the row with the same id in the new DB is not rewritten": { same: JSON.stringify(placed) === JSON.stringify(after), status: after?.status, cache_table_name: after?.cache_table_name },
                }
            } finally {
                await next.end()
            }
        }
    } finally {
        child.kill("SIGTERM")
        await new Promise(resolve => child.once("exit", resolve))
    }
    if (process.env.GOLDEN_TR_LOG) { console.log(output) }
    return out
}

let result: Record<string, unknown> = {}
try {
    result = await run()
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await redis.flushdb().catch(() => undefined)
    redis.disconnect()
    await admin.end()
}
compareGolden(GOLDEN_PATH, result)
