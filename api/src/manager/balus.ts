import _ from "ansuko"
import { TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import pg from "pg"
import { Redis } from "ioredis"
import { readdirSync, rmSync } from "node:fs"
import path from "node:path"
import { AnyObject, DBOptions, RedisOptions } from "kazamap-shared/types"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { GetClient, GetSystemSchemaName } from "kazamap-shared/helpers/db"
import { Client as RedisClient } from "kazamap-shared/helpers/redis"
import { PauseApiQueues, ResumeApiQueues } from "@src/manager/server_admin"
import { IsPublicSchema } from "kazamap-shared/helpers/owner_role"
import { TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl"
import { ParseDbUrl, ParseRedisUrl } from "kazamap-shared/setup/connection"
import { FetchTileServerConnection, SameDbTarget } from "@src/manager/setup/tile_server"
import { TileCacheSchema, TileSystemSchema } from "@src/manager/tile_schemas"

// SECURITY (irreversible delete): removes a bundled kazamap setup entirely (the first stage of `kazamap balus`).
// Runs only with the bundled database (db.yaml points to the same target as BUILTIN_DB_INTERNAL_URL) and the bundled Redis
// (redis.yaml matches BUILTIN_REDIS_INTERNAL_URL).
// Removes: DROP ... CASCADE of api's system schema and tile-server's schema and cache schema (only when on the same database);
// FLUSHDB of the configured db of the app Redis and the tile Redis (TILE_SERVER_REDIS_URL; other dbs are untouched);
// everything inside api's CONFIG_DIR.
// api's queues are paused first (Queue.pause), so a running api worker does not pick up jobs while things are being removed.
// tile-server's settings (tile_config_store) are not touched (tile-server gets no endpoint for deleting them).
// Volumes (db_store, raster_store, tile_config_store, ...) cannot be removed from inside a container, so the second stage is
// `docker compose down -v` on the host (the CLI explains it).
// External destinations (S3, dir) are not touched (published output; only their names are shown). Roles (owner roles, strict mode
// login roles) go away with the database in the second stage.
// When changing: keep the bundled-only checks in PlanBalus ahead of anything that removes data.

/** Why balus stopped (the CLI prints it in one line) */
export class BalusError extends Error {
    constructor(readonly reason: string, message: string) { super(message) }
}

/** How long to wait for tile-server (ms) */
const TILE_TIMEOUT_MS = 10_000
/** Lock wait limit for DROP SCHEMA (otherwise it waits forever while a long api or tile-server task holds a table) */
const DROP_LOCK_TIMEOUT = "30s"
/** How long to wait for the tile Redis (ms) */
const TILE_REDIS_TIMEOUT_MS = 3_000

/** What balus will remove (made by PlanBalus without changing anything) */
export interface BalusPlan {
    db: { host: string, port: number, database: string }
    /** api's system schema (the name the user types to confirm) */
    apiSchema: string
    tile: {
        /** Whether tile-server was reached (GET /connection) */
        reachable: boolean
        /** tile-server's schema and cache schema (if unreachable, the names api remembers, or env) */
        schema: string
        cacheSchema: string
        /** tile-server uses another database (not the bundled setup, so nothing on the tile side is touched) */
        otherDb: boolean
        /** Why it could not be reached */
        error: string | null
    }
    /** Redis to flush (app and tile; tile is null when tile-server uses another database) */
    redis: { app: { host: string, port: number, db: number }, tile: { host: string, port: number, db: number } | null }
    configDir: string
    configEntries: string[]
    /** Destinations registered in tile-server (name, type). null if unreadable */
    destinations: { name: string, type: string }[] | null
}

const parseRedisYaml = (): RedisOptions | null => (ConfigGet<RedisOptions>("redis") || null)

/**
 * SECURITY (irreversible delete): checks that this is the bundled setup and lists what would be removed (changes nothing).
 * Throws BalusError when the database or Redis is not the bundled one, the system schema is missing or public, or TILE_SERVER_REDIS_URL is
 * set but cannot be read (the tile Redis would silently be left as it is).
 */
export const PlanBalus = async (): Promise<BalusPlan> => {
    const dbYaml = ConfigGet<DBOptions>("db") || null
    if (!dbYaml) { throw new BalusError("no_db_config", "the DB is not configured (no db.yaml in CONFIG_DIR); nothing to remove") }
    const builtinDb = ParseDbUrl(process.env.BUILTIN_DB_INTERNAL_URL ?? "")
    if (!builtinDb || !SameDbTarget(dbYaml as AnyObject, { host: builtinDb.host, port: builtinDb.port ?? 5432, database: builtinDb.database })) {
        throw new BalusError("not_builtin_db", "balus removes only the bundled setup; db.yaml points to a DB of your own (not the bundled db service). Nothing was changed")
    }
    const redisYaml = parseRedisYaml()
    const builtinRedis = ParseRedisUrl(process.env.BUILTIN_REDIS_INTERNAL_URL ?? "")
    if (!redisYaml || !builtinRedis || _.trim(String(redisYaml.host ?? "")) !== builtinRedis.host || (_.toNumber(redisYaml.port) ?? 6379) !== builtinRedis.port) {
        throw new BalusError("not_builtin_redis", "balus removes only the bundled setup; redis.yaml points to a Redis of your own (not the bundled redis-app). Nothing was changed")
    }
    const apiSchema = _.trim(GetSystemSchemaName() ?? "")
    if (!apiSchema || IsPublicSchema(apiSchema)) {
        throw new BalusError("no_system_schema", `db.yaml has no system_schema of its own (${apiSchema || "empty"}); balus does not drop it`)
    }
    const configDir = process.env.CONFIG_DIR
    if (!configDir) { throw new BalusError("no_config_dir", "CONFIG_DIR is not set") }

    const db = { host: String(dbYaml.host), port: _.toNumber(dbYaml.port) ?? 5432, database: String(dbYaml.database) }
    let connection: AnyObject | null = null
    let error: string | null = null
    try {
        connection = await FetchTileServerConnection()
        if (!connection) { error = "the tile-server is not known (TILE_SERVER_INTERNAL_URL / TILE_SERVER_API_KEY) or did not answer" }
    } catch (e) {
        error = (e as Error)?.message ?? String(e)
    }
    const target = connection?.target as AnyObject | undefined
    const otherDb = !!target?.host && !SameDbTarget(target, db)
    const schema = _.trim(String(connection?.system_schema ?? "")) || TileSystemSchema()
    const cacheSchema = _.trim(String(connection?.cache_schema ?? "")) || (connection ? TileCacheSchemaName(schema) : TileCacheSchema())

    const tileRedis = ParseRedisUrl(process.env.TILE_SERVER_REDIS_URL ?? "")
    if (!otherDb && !tileRedis && _.trim(process.env.TILE_SERVER_REDIS_URL)) {
        throw new BalusError("tile_redis_unreadable", "TILE_SERVER_REDIS_URL cannot be read as redis://user:password@host:port/db (percent-encode special characters in the password, e.g. % as %25); the tile Redis would be left as it is. Nothing was changed")
    }
    return {
        db,
        apiSchema,
        tile: { reachable: !!connection, schema, cacheSchema, otherDb, error },
        redis: {
            app: { host: String(redisYaml.host), port: _.toNumber(redisYaml.port) ?? 6379, db: _.toNumber(redisYaml.db) ?? 0 },
            tile: !otherDb && tileRedis ? { host: tileRedis.host, port: tileRedis.port, db: tileRedis.database } : null,
        },
        configDir,
        configEntries: readdirSync(configDir).sort(),
        destinations: connection ? await readDestinations() : null,
    }
}

const tileGet = async (urlPath: string): Promise<Response> => {
    const url = _.trim(process.env.TILE_SERVER_INTERNAL_URL)
    const key = TileServerApiKey()
    if (!url || !key) { throw new Error("the tile-server is not known (TILE_SERVER_INTERNAL_URL / TILE_SERVER_API_KEY)") }
    return fetch(`${url.replace(/\/+$/, "")}${urlPath}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TILE_TIMEOUT_MS) })
}

/** tile-server's GET /destinations (name and type only; buckets and root paths are not returned). null if unreadable */
const readDestinations = async (): Promise<{ name: string, type: string }[] | null> => {
    try {
        const res = await tileGet("/destinations")
        if (!res.ok) { return null }
        const rows = ((await res.json()) as AnyObject)?.rows
        return Array.isArray(rows) ? rows.map((r: AnyObject) => ({ name: String(r.name), type: String(r.type) })) : null
    } catch {
        return null
    }
}

/**
 * Connects as the admin user (superuser); the db.yaml user when su is not given.
 * If not a superuser, closes and throws BalusError (the CLI points to --su-user).
 */
export const OpenBalusDb = async (su: { user: string, password: pg.ClientConfig["password"] } | null): Promise<pg.Client> => {
    const client = await GetClient(undefined, false, { userSearchPath: true, ...(su ? { connection: { user: su.user, password: su.password } } : {}) })
    const me = (await client.query<{ name: string, super: boolean }>("SELECT current_user AS name, rolsuper AS super FROM pg_catalog.pg_roles WHERE rolname = current_user")).rows[0]
    if (!me?.super) {
        await client.end().catch(() => undefined)
        throw new BalusError("not_superuser", `${me?.name ?? "the DB user"} is not a superuser and cannot drop the tile-server's schemas; give the bundled DB's admin user with --su-user (the password from --su-password, PGPASSWORD, .pgpass or a prompt)`)
    }
    return client
}

/** Per schema: whether it exists and how many tables (including views and materialized views) it has */
export const CountSchemaObjects = async (client: pg.Client, schemas: string[]): Promise<{ schema: string, exists: boolean, relations: number }[]> => {
    const { rows } = await client.query<{ schema: string, exists: boolean, relations: string }>(
        `SELECT s.name AS schema, n.oid IS NOT NULL AS exists,
                (SELECT pg_catalog.count(*) FROM pg_catalog.pg_class c WHERE c.relnamespace = n.oid AND c.relkind IN ('r', 'p', 'v', 'm', 'f')) AS relations
           FROM pg_catalog.unnest($1::text[]) WITH ORDINALITY AS s(name, ord)
           LEFT JOIN pg_catalog.pg_namespace n ON n.nspname = s.name
          ORDER BY s.ord`,
        [schemas],
    )
    return rows.map(r => ({ schema: r.schema, exists: r.exists, relations: Number(r.relations) }))
}

/** Schemas to drop (api, tile, tile cache; only api when tile-server uses another database). Duplicates are merged; public is never included */
export const BalusSchemas = (plan: BalusPlan): string[] =>
    _.uniq([plan.apiSchema, ...(plan.tile.otherDb ? [] : [plan.tile.schema, plan.tile.cacheSchema])].filter(s => !!s && !IsPublicSchema(s)))

export interface BalusStepResult {
    step: "queues" | "db" | "redis_app" | "redis_tile" | "config_dir"
    ok: boolean
    /** What was or was not done (a short sentence; no values or secrets) */
    detail: string
}

/**
 * Removes everything. Pauses api's queues first (a failure is recorded and it goes on). If the database step (one transaction) fails,
 * it resumes the queues and stops without touching anything else (so it can be run again). Redis failures are recorded and it goes on
 * (down -v in the second stage removes them). CONFIG_DIR goes last, since it cannot be run again once that is gone.
 */
export const RunBalus = async (plan: BalusPlan, client: pg.Client): Promise<BalusStepResult[]> => {
    const results: BalusStepResult[] = []
    const schemas = BalusSchemas(plan)
    let paused = false
    try {
        await PauseApiQueues()
        paused = true
        results.push({ step: "queues", ok: true, detail: "paused the api's job queues (running jobs are not stopped)" })
    } catch (e) {
        results.push({ step: "queues", ok: false, detail: `could not pause the api's job queues: ${(e as Error)?.message ?? e}` })
    }
    try {
        await client.query("BEGIN")
        await client.query(`SET LOCAL lock_timeout = '${DROP_LOCK_TIMEOUT}'`)
        for (const s of schemas) {
            await client.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(s)} CASCADE`)
        }
        await client.query("COMMIT")
        results.push({ step: "db", ok: true, detail: `dropped ${schemas.join(", ")}` })
    } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined)
        const resumed = paused ? await ResumeApiQueues().then(() => "; the api's job queues were resumed", e => `; could not resume the api's job queues (${(e as Error)?.message ?? e})`) : ""
        results.push({ step: "db", ok: false, detail: `nothing was dropped: ${(e as Error)?.message ?? e}${resumed}` })
        return results
    }

    try {
        await (await RedisClient()).flushdb()
        results.push({ step: "redis_app", ok: true, detail: `flushed db ${plan.redis.app.db}` })
    } catch (e) {
        results.push({ step: "redis_app", ok: false, detail: (e as Error)?.message ?? String(e) })
    }

    if (plan.redis.tile) {
        const tileUrl = ParseRedisUrl(process.env.TILE_SERVER_REDIS_URL ?? "")!
        const tile = new Redis({
            host: tileUrl.host, port: tileUrl.port, db: tileUrl.database, username: tileUrl.user, password: tileUrl.password,
            tls: tileUrl.tls ? {} : undefined,
            lazyConnect: true, connectTimeout: TILE_REDIS_TIMEOUT_MS, maxRetriesPerRequest: 0, enableOfflineQueue: false, retryStrategy: () => null,
        })
        tile.on("error", () => { })
        try {
            await tile.connect()
            await tile.flushdb()
            results.push({ step: "redis_tile", ok: true, detail: `flushed db ${plan.redis.tile.db}` })
        } catch (e) {
            results.push({ step: "redis_tile", ok: false, detail: (e as Error)?.message ?? String(e) })
        } finally {
            tile.disconnect()
        }
    }

    try {
        const entries = readdirSync(plan.configDir).sort()
        for (const name of entries) { rmSync(path.resolve(plan.configDir, name), { recursive: true, force: true }) }
        results.push({ step: "config_dir", ok: true, detail: entries.length ? `removed ${entries.join(", ")}` : "already empty" })
    } catch (e) {
        results.push({ step: "config_dir", ok: false, detail: (e as NodeJS.ErrnoException)?.code ?? String(e) })
    }
    return results
}
