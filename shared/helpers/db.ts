import path from "node:path";
import { DBOptions, DBRoleConnection } from "../types";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net"
import { AsyncLocalStorage } from "node:async_hooks"
import * as yaml from "js-yaml"
import pg, { QueryResultRow } from "pg"
import _ from "ansuko";
import {Get as GetConfig} from "./config"
import { DBConfig } from "../types/connection";
import { QUERY_SEARCH_PATH_MAX } from "../types/queries";

// Shared PostgreSQL access: per-tenant pools, connection generations, role connections for strict mode,
// and the Query / Rows / First helpers that expand the system schema into SQL.

/**
 * Config and pools of one database. A multi-database tile-server holds one per tenant.
 * db.yaml is the "default" context; the API and a single-database tile-server use only that one.
 */
type DbContext = {
    tenantId: string
    // How the config is read (default: db.yaml; registered tenants: the options passed to RegisterTenant)
    load: () => DBOptions | null
    config?: DBOptions
    pool?: pg.Pool
    // Strict mode: pools of login connections per pg_role. Key is the pg_role
    rolePools: Map<string, pg.Pool>
    // Pool of tile-server's render user (render in db.yaml)
    renderPool?: pg.Pool
    // Dedicated pools for operations that hold a connection for long (TryDedicatedClient). Key is the purpose
    dedicatedPools: Map<string, pg.Pool>
    // Connection generation (see RunInDbGeneration). Per context, so replacing one tenant does not stop other tenants' jobs
    generation: number
    // Removed from the registry (UnregisterTenant). Running requests and jobs still hold the context, so no new pools may be created for it
    retired?: boolean
}

export const DEFAULT_TENANT = "default"

const newContext = (tenantId: string, load: () => DBOptions | null): DbContext =>
    ({ tenantId, load, rolePools: new Map(), dedicatedPools: new Map(), generation: 0 })

const contexts = new Map<string, DbContext>([[DEFAULT_TENANT, newContext(DEFAULT_TENANT, () => GetConfig<DBOptions>("db") || null)]])

/**
 * Tenant context. Carried with AsyncLocalStorage like the DB generation (generationStore), so it also reaches promise chains and
 * setInterval inside requests and jobs. It holds the context itself, not the name: if the registry changes after a start,
 * running work keeps the context it started with.
 */
const tenantStore = new AsyncLocalStorage<DbContext>()

/** Whether touching the database without a tenant context throws (RequireTenantContext) */
let tenantContextRequired = false

const tenantError = (reason: string, tenantId?: string) => new Error(_.jsonStringify({
    position: "DB_HELPER",
    reason,
    tenant: tenantId,
}))

/**
 * SECURITY (tenant isolation, fail closed): from now on, touching the database outside a tenant context (RunInTenant) throws
 * tenant_context_missing. tile-server calls it at startup when servers.yaml exists. Failing is better than a code path that
 * forgot the context silently falling back to the default database (a request of one tenant reading the default database or cache).
 * Processes that never call it (the API, a single-database tile-server) use default without a context.
 */
export const RequireTenantContext = (): void => { tenantContextRequired = true }

/**
 * Registers a tenant context (from servers.yaml). Pools are created on first use. default and existing names cannot be registered
 * (use ReplaceTenant to replace and UnregisterTenant to remove, both on reload).
 */
export const RegisterTenant = (tenantId: string, options: DBOptions): void => {
    if (contexts.has(tenantId)) { throw tenantError("tenant_already_registered", tenantId) }
    contexts.set(tenantId, newContext(tenantId, () => options))
}

/**
 * SECURITY (tenant isolation): removes a tenant context (a tenant deleted from servers.yaml on reload). RunInTenant then fails
 * with unknown_tenant. Running requests and jobs keep the context they started with, and statements on connections already
 * borrowed run to the end. The generation is raised, so borrowing a new connection inside RunInDbGeneration throws db_switched,
 * and outside it no new pool is created for the removed context (tenant_removed). Pools close once borrowed connections
 * are returned (without waiting). When changing: keep RunInTenant failing for unknown tenants.
 */
export const UnregisterTenant = (tenantId: string): void => {
    const ctx = contexts.get(tenantId)
    if (!ctx || tenantId === DEFAULT_TENANT) { throw tenantError("unknown_tenant", tenantId) }
    contexts.delete(tenantId)
    ctx.retired = true
    ctx.generation++
    void closeContext(ctx).catch(e => console.warn("[DB_HELPER]", "closing the pools of a removed tenant failed", tenantId, (e as Error)?.message))
}

/**
 * SECURITY (tenant isolation): replaces a tenant context's config (a tenant whose db or role_mode in servers.yaml changed on reload).
 * Works like Reload (the replacement by PUT /setup): with sameTarget (same host, port, database, system_schema) the generation
 * stays and new pools are used from the next borrow; otherwise the generation is raised and running work stops with db_switched.
 * Closing the old pools is not awaited. Other tenants' contexts are not touched.
 */
export const ReplaceTenant = async (tenantId: string, options: DBOptions, opts: { sameTarget: boolean }): Promise<void> => {
    const ctx = contexts.get(tenantId)
    if (!ctx || tenantId === DEFAULT_TENANT) { throw tenantError("unknown_tenant", tenantId) }
    ctx.load = () => options
    await reloadContext(ctx, { sameTarget: opts.sameTarget, wait: false })
}

/** Runs fn in the tenant's context (call at gateway and worker entry points). An unregistered tenant throws unknown_tenant without touching the database */
export const RunInTenant = <T>(tenantId: string, fn: () => T): T => {
    const ctx = contexts.get(tenantId)
    if (!ctx) { throw tenantError("unknown_tenant", tenantId) }
    return tenantStore.run(ctx, fn)
}

/** Current tenant name. default outside a context (null after RequireTenantContext) */
export const CurrentTenant = (): string | null =>
    tenantStore.getStore()?.tenantId ?? (tenantContextRequired ? null : DEFAULT_TENANT)

/** Current context. default outside a context (throws after RequireTenantContext) */
const current = (): DbContext => {
    const ctx = tenantStore.getStore()
    if (ctx) { return ctx }
    if (tenantContextRequired) { throw tenantError("tenant_context_missing") }
    return contexts.get(DEFAULT_TENANT)!
}

/**
 * Borrowed connections (from pool acquire to release) with their pool and context. Used when changing the database connection
 * to wait for or stop running work (BusyDbSessions, CancelBusyDbSessions; both only for the current context).
 * Counts only connections of this process.
 */
const busyClients = new Map<pg.PoolClient, { label: string, pool: pg.Pool, ctx: DbContext }>()

/**
 * Connection generation (unrelated to layer generations): raised by one every time the database connection is replaced (Reload),
 * but not for a change of only user or password on the same database (Reload with sameTarget).
 * Jobs and requests run under the generation they started with (RunInDbGeneration); borrowing a new connection after a
 * replacement throws db_switched. This keeps a job holding row ids of the old database from overwriting other rows with the same
 * ids in the new one (BullMQ's obliterate does not stop running work). A connection already borrowed still points at the old
 * database, so it may be used (it writes to the right database). The generation travels with AsyncLocalStorage, so it also
 * reaches setInterval (heartbeat) and promise chains in a job. Outside RunInDbGeneration (startup, setup) nothing is checked.
 * The generation is per context (DbContext.generation); the pair of starting context and generation is kept (call it inside RunInTenant).
 */
const generationStore = new AsyncLocalStorage<{ ctx: DbContext, generation: number }>()

/** Runs fn under the current generation (call at job and request entry points) */
export const RunInDbGeneration = <T>(fn: () => T): T => {
    const ctx = current()
    return generationStore.run({ ctx, generation: ctx.generation }, fn)
}

const switchedSinceStart = (): boolean => {
    const started = generationStore.getStore()
    return started !== undefined && started.generation !== started.ctx.generation
}

/** Open GetClient connections (single connections outside the pools; removed when closed) */
const singleClients = new Set<pg.Client>()

/**
 * SECURITY (job isolation): stops all database work of this process (when the process ends, right after restart or SIGTERM
 * returned jobs to the queue). Raises the generation of every context (borrowing a new connection inside RunInDbGeneration
 * throws db_switched) and sends a cancel request for statements running on borrowed connections.
 * A job returned to the queue must not keep running here after another task picked it up (no job runs in two places at once).
 * Requests still streaming their response stop too: everything stops, not only jobs. Returns the number of cancel requests sent.
 */
export const AbandonAllDbWork = async (): Promise<number> => {
    for (const ctx of contexts.values()) { ctx.generation++ }
    // Both pool connections and single connections outside the pools (GetClient, e.g. rebuilding layers without a pg_role)
    const sent = await Promise.all([...busyClients.keys(), ...singleClients].map(client => CancelClientQuery(client)))
    return sent.filter(Boolean).length
}

/** Inside RunInDbGeneration, throws if the connection was replaced after the start (call before borrowing a connection) */
const assertDbGeneration = (): void => {
    if (!switchedSinceStart()) { return }
    throw new Error(_.jsonStringify({
        position: "DB_HELPER",
        reason: "db_switched",
        message: "the database connection was switched (or the process is stopping) after this job or request started",
    }))
}

/**
 * Inside RunInDbGeneration, whether the connection was replaced after the start (does not throw). Checked after finishing writes
 * to the old database on a borrowed connection, so contents of the old database are not written outside it (Redis metadata and so on).
 * false outside RunInDbGeneration.
 */
export const DbSwitchedSinceStart = (): boolean => switchedSinceStart()

/** Whether the error is db_switched (for callers that end quietly) */
export const IsDbSwitchedError = (e: unknown): boolean => /"reason":"db_switched"/.test((e as Error)?.message ?? "")

/**
 * Catches a connection's 'error' (socket closed, backend terminated). Without a listener, uncaughtException would crash the process.
 * pg-pool attaches its own listener only to idle connections and removes it when lending one, so disconnects while borrowed land here.
 * node-pg rejects the running statement with the same error, so this only marks the connection broken
 * (it is discarded on release: RollbackAndRelease, Query).
 */
export const GuardClientErrors = <C extends pg.Client | pg.PoolClient>(client: C, label: string): C => {
    client.on("error", e => {
        MarkClientBroken(client)
        console.warn("[DB_HELPER]", "connection error", label, (e as Error)?.message)
    })
    return client
}

let passwordHintShown = false
/**
 * Adds, once, a hint about the cause to a connection failure where the password the database asked for could not be given
 * (node-pg's "client password must be a string"). Usually the config secret is unreadable (lost or different key), which pg's
 * message does not reveal. What is thrown does not change.
 */
const hintPasswordError = (e: unknown): void => {
    if (passwordHintShown || !/password must be a string/.test(String((e as Error)?.message ?? ""))) { return }
    passwordHintShown = true
    console.error("[DB_HELPER]", "the database asked for a password, but db.yaml has none that can be read (not set, or encrypted with a config key that is missing or different; the [CONFIG] log at startup says which). Restore the config key, or write the password again in plain text and restart: see the config-secrets guide, \"When the key is lost\".")
}

/** Borrows a connection from a pool (adds the password hint when it cannot connect; hintPasswordError) */
const connectPool = async (p: pg.Pool): Promise<pg.PoolClient> => {
    try {
        return await p.connect()
    } catch (e) {
        hintPasswordError(e)
        throw e
    }
}

/** Called when a pool is created: tracks borrowed connections in busyClients and catches 'error' of connections and the pool */
const trackBusy = (p: pg.Pool, label: string, ctx: DbContext): pg.Pool => {
    // Contexts other than default get the tenant name as a prefix, so logs and BusyDbSessions show whose connection it is
    if (ctx.tenantId !== DEFAULT_TENANT) { label = `${ctx.tenantId}/${label}` }
    p.on("acquire", client => { busyClients.set(client, { label, pool: p, ctx }) })
    p.on("release", (_err, client) => { busyClients.delete(client) })
    p.on("connect", client => { GuardClientErrors(client, label) })
    // Disconnect of an idle connection (pg-pool discards it, then emits 'error' on the pool)
    p.on("error", e => { console.warn("[DB_HELPER]", "idle connection error", label, (e as Error)?.message) })
    return p
}

export type QueryConfig = (pg.QueryArrayConfig | pg.QueryConfig) & {rawResponse?: boolean}
export type pgClient = pg.Client | pg.PoolClient
export type pgResult<T extends QueryResultRow = any> = pg.QueryResult<T> | pg.QueryArrayResult<any[]>
export type SimpleQueryFunc = {
    <T extends pg.QueryResultRow>(sql: string, client?:pgClient): Promise<T[] | null>
    <T extends pg.QueryResultRow>(sql: string, options: QueryConfig & { rawResponse: false | undefined }, client?:pgClient): Promise<T[] | null>
    <T extends pg.QueryResultRow>(sql: string, values: any[], options: QueryConfig & { rawResponse: false | undefined }, client?:pgClient): Promise<T[] | null>
}

/** Config of the current context (read if not yet loaded; throws if unreadable or incomplete) */
const getConfig = (force:boolean = false): DBOptions => {
    const ctx = current()
    if (ctx.retired) { throw tenantError("tenant_removed", ctx.tenantId) }
    if (ctx.config && !force) { return ctx.config }

    ctx.config = ctx.load() || undefined
    if (!ctx.config) {
        throw new Error(_.jsonStringify({
            position: "DB_HELPER",
            reason: "config_not_defined",
        }))
    }
    if (!ctx.config.host || !ctx.config.user || !ctx.config.database) {
        ctx.config = undefined
        throw new Error(_.jsonStringify({
            position: "DB_HELPER",
            reason: "invalid_config"
        }))
    }
    return ctx.config
}

const isClient = (x: unknown): x is pgClient =>
    x instanceof pg.Client || (typeof (x as any)?.query === "function")

const secToMillis = (val: unknown): number | undefined => {
    const n = _.toNumber(val)
    return n ? n * 1000 : undefined
}

export const ValidConfig = (): boolean => {
    try {
        getConfig()
        return true
    } catch {
        return false
    }
}

/**
 * Margin by which the client-side query_timeout exceeds PG's statement_timeout. PG cuts off first with 57014; node-pg's
 * query_timeout ("Query read timeout") is only a safety net for when no response comes back.
 */
const QUERY_TIMEOUT_MARGIN_MS = 5000

/** Whether the error is node-pg's query_timeout (the connection is still running the abandoned statement, so discard it instead of reusing) */
export const IsQueryReadTimeout = (e: unknown): boolean => (e as Error)?.message === "Query read timeout"

const withMargin = (ms: number | undefined): number | undefined => ms ? ms + QUERY_TIMEOUT_MARGIN_MS : undefined

/**
 * PG duration setting (statement_timeout and so on) in milliseconds. A number has no unit (ms); strings look like "300ms", "5s",
 * "30min", "1h", "1d", "500us". null if unreadable (a value PG would reject; the caller changes nothing).
 */
export const PgDurationMs = (v: string | number | null | undefined): number | null => {
    if (typeof v === "number") { return Number.isFinite(v) && v >= 0 ? v : null }
    const m = /^\s*(\d+(?:\.\d+)?)\s*(us|ms|s|min|h|d)?\s*$/.exec(v ?? "")
    if (!m) { return null }
    const unit = { us: 0.001, ms: 1, s: 1000, min: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] ?? "ms"] ?? 1
    return Number(m[1]) * unit
}

// Original query_timeout of connections extended by ExtendQueryTimeout. Restored at the next borrow (prepareClient, RoleClient)
const baseQueryTimeouts = new WeakMap<pgClient, number | undefined>()
// On every client.query without its own query_timeout, node-pg reads client.connectionParameters.query_timeout (not typed in @types/pg)
type WithConnectionParameters = { connectionParameters?: { query_timeout?: number } }

/**
 * When statement_timeout is set inside a transaction (SET LOCAL; the API's GuardTransaction), sets the client-side query_timeout
 * to that statement_timeout plus the margin, for as long as this connection is borrowed. It changes the connection's value rather
 * than per query, so paths calling client.query directly (COPY, the query tab's readUserRows) are covered too. Only extends, never
 * shortens. statement_timeout 0 (unlimited, e.g. export) means no query_timeout. The original value is restored at the next borrow.
 *
 * SECURITY (SQL sandbox, resource limits): the client-side read timeout is set even when db.yaml configured none (no
 * statement_timeout_sec or pool_options.query_timeout_sec). PG arms statement_timeout when it reads the Execute message, but a
 * statement can still disable it at plan time with an IMMUTABLE function that calls set_config('statement_timeout', '0', true)
 * (constant-folded before execution; the per-row set_config the golden tests cover does not do this). Without a client-side read
 * timeout, that statement then runs unbounded and holds the connection. node-pg abandons the read at statement_timeout + margin,
 * which frees the pool slot, and the statement still running in PG is cancelled (AbandonClient).
 * When changing: keep a finite query_timeout for every finite statement_timeout (0 stays unlimited for export).
 */
export const ExtendQueryTimeout = (client: pgClient, statementTimeout: string | number | null | undefined) => {
    const params = (client as unknown as WithConnectionParameters).connectionParameters
    const ms = PgDurationMs(statementTimeout)
    if (!params || ms === null) { return }
    if (!baseQueryTimeouts.has(client)) { baseQueryTimeouts.set(client, params.query_timeout) }
    params.query_timeout = ms === 0 ? 0 : Math.max(params.query_timeout ?? 0, ms + QUERY_TIMEOUT_MARGIN_MS)
}

/** Restores a query_timeout extended by ExtendQueryTimeout (called on every borrow from a pool) */
const restoreQueryTimeout = (client: pgClient) => {
    if (!baseQueryTimeouts.has(client)) { return }
    const params = (client as unknown as WithConnectionParameters).connectionParameters
    if (params) { params.query_timeout = baseQueryTimeouts.get(client) }
    baseQueryTimeouts.delete(client)
}

/** Connect timeout when db.yaml has no connection_timeout_sec (ms; undefined is node-pg's default: wait until the OS TCP timeout) */
let defaultConnectionTimeoutMs: number | undefined

/**
 * Sets the connect timeout (seconds) used when db.yaml (or db in servers.yaml) has no connection_timeout_sec, for this process only.
 * Keeps tile-server's migrate at startup (migrate.js) from blocking the whole startup until the TCP timeout (about 2 minutes on Linux)
 * for an unreachable tenant.
 */
export const SetDefaultConnectionTimeoutSec = (sec: number | undefined): void => { defaultConnectionTimeoutMs = secToMillis(sec) }

const getClientConfig = (cf?:DBOptions): pg.ClientConfig => {
    cf ??= getConfig()
    return {
        host: cf.host,
        user: cf.user,
        password: cf.password,
        port: cf.port,
        database: cf.database,
        ssl: cf.ssl,
        statement_timeout: secToMillis(cf.statement_timeout_sec),
        query_timeout: withMargin(secToMillis(cf.statement_timeout_sec)),
        connectionTimeoutMillis: secToMillis(cf.connection_timeout_sec) ?? defaultConnectionTimeoutMs,
        keepAlive: _.toBool(cf.keep_alive) ?? undefined,
        keepAliveInitialDelayMillis: secToMillis(cf.keep_alive_initial_delay_sec),
        idle_in_transaction_session_timeout: secToMillis(cf.idle_in_transaction_session_timeout),
        options: cf.options,
    }

}

/** Pool idle timeout when pool_options.idle_timeout_sec is missing (ms; undefined is node-pg's default, 10 seconds) */
let defaultPoolIdleTimeoutMs: number | undefined

/**
 * Sets the idle seconds before a pool connection is closed when pool_options.idle_timeout_sec is missing (this process only;
 * tile-server calls it at startup). With node-pg's default of 10 seconds, tiles right after opening a map or after a short pause
 * start with a new connection (about 100 ms) and the first ST_Transform of that connection (0.7 to 1 second).
 * The API keeps the default (10 seconds).
 */
export const SetDefaultPoolIdleTimeoutSec = (sec: number | undefined): void => { defaultPoolIdleTimeoutMs = secToMillis(sec) }

const getPoolConfig = (cf?: DBOptions): pg.PoolConfig => {
    const cc = getClientConfig()
    cf ??= getConfig()

    return {
        ...cc,
        query_timeout: secToMillis(cf.pool_options?.query_timeout_sec) ?? cc.query_timeout,
        connectionTimeoutMillis: secToMillis(cf.pool_options?.connection_timeout_sec) ?? cc.connectionTimeoutMillis,
        idleTimeoutMillis: secToMillis(cf.pool_options?.idle_timeout_sec) ?? defaultPoolIdleTimeoutMs,
        max: _.toNumber(cf.pool_options?.max_connection) ?? undefined,        
    }
}

/**
 * Transactions started by kazamap are fixed to READ COMMITTED.
 * Some code relies on a snapshot per statement (an append save reads, in the statement after waiting for an advisory lock,
 * the version committed first, to detect conflicts). With default_transaction_isolation = 'repeatable read' on the user's
 * database or role, it would read the first statement's snapshot, both of two saves would "match old", and one change would be lost.
 * It is set in BEGIN so only kazamap's own transactions are affected and the user's settings stay unchanged.
 */
const BEGIN_SQL = "BEGIN ISOLATION LEVEL READ COMMITTED"

/**
 * search_path of kazamap's connections: **pg_catalog and pg_temp only**.
 * SECURITY (search_path): with any other schema on it, a function or operator placed there whose argument types match better than
 * the built-in one would be chosen and run with kazamap's connection role (the CVE-2018-1058 pattern). Even the system schema alone
 * had this problem whenever someone could CREATE in it. kazamap's SQL qualifies its own tables and functions with `$T{}`,
 * temp tables with `pg_temp.` and PostGIS with the extension's schema, so the only names resolved through the path are
 * pg_catalog built-ins; closing the whole path blocks any missed qualification by design.
 * pg_temp is listed last explicitly (otherwise it is implicitly first for table names; functions and operators are never
 * looked up in pg_temp). User SQL switches to the user's path with UseSearchPath / UseUserSearchPath (users need not fully
 * qualify names). Without a system schema (before setup) nothing is changed.
 * When changing: do not add schemas here; qualify names in kazamap's SQL instead.
 */
export const KAZAMAP_SEARCH_PATH = "pg_catalog, pg_temp"
const systemSearchPathSql = (cf: DBOptions): string | null =>
    cf.system_schema ? `SET search_path TO ${KAZAMAP_SEARCH_PATH}` : null

/** Before running user SQL, resets search_path to the connection default (the login role's default, usually "$user", public). Call inside a transaction */
export const UseUserSearchPath = (client: pgClient) => client.query("SET LOCAL search_path TO DEFAULT")

/**
 * SECURITY (search_path): validates a search_path chosen by the user. null and undefined give null (the connection default).
 * undefined for a wrong shape (the caller answers 400 / 422). An array of schema names: at most QUERY_SEARCH_PATH_MAX,
 * 1 to 63 bytes each, no NUL, duplicates removed.
 * Names starting with pg_ are not allowed: pg_catalog placed later would let functions of other schemas win over built-ins,
 * and pg_temp would make functions of the temp schema resolvable. Users cannot create pg_ schemas, so there is no other reason
 * to list one. Missing schemas are not checked; PostgreSQL skips them.
 */
export const NormalizeSearchPath = (v: unknown): string[] | null | undefined => {
    if (_.isNil(v)) { return null }
    if (!Array.isArray(v) || v.length > QUERY_SEARCH_PATH_MAX) { return undefined }
    const ok = v.every(s => typeof s === "string" && s.length > 0 && Buffer.byteLength(s) <= 63 && !s.includes("\0") && !s.startsWith("pg_"))
    return ok ? _.uniq(v as string[]) : undefined
}

/**
 * Sets search_path before running user SQL (call inside a transaction). null means the connection default (UseUserSearchPath).
 * SECURITY (SQL): the path is the quoted identifiers joined with `, `, bound as the set_config value (never embedded in the SQL text).
 * An empty array means pg_catalog only.
 */
export const UseSearchPath = async (client: pgClient, searchPath: string[] | null) => {
    if (!searchPath) { return UseUserSearchPath(client) }
    return client.query("SELECT pg_catalog.set_config('search_path', $1, true)", [SearchPathConfigValue(searchPath)])
}

/**
 * Value to bind to set_config('search_path', $n, true), for combining UseSearchPath with other set_config calls in one statement.
 * null is the connection default: set_config treats a NULL value like RESET (same as SET LOCAL search_path TO DEFAULT; confirmed on PG 17).
 */
export const SearchPathConfigValue = (searchPath: string[] | null): string | null =>
    searchPath ? searchPath.map(s => pg.escapeIdentifier(s)).join(", ") : null

/** After UseUserSearchPath, switches back to kazamap's search_path before reading or writing kazamap's tables in the same transaction */
export const UseSystemSearchPath = async (client: pgClient) => {
    const sql = systemSearchPathSql(getConfig())
    await client.query(sql ? sql.replace(/^SET /, "SET LOCAL ") : "SET LOCAL search_path TO DEFAULT")
}

/**
 * Opens a single connection (no pool). search_path is pg_catalog, pg_temp only, as with Client.
 * userSearchPath: true leaves search_path alone (migrations: CREATE EXTENSION must install where it normally would).
 * connection replaces only user and password of db.yaml's connection settings (--su-user of the upgrade CLI).
 */
export const GetClient = async (role?: string, beginTransaction: boolean = false, options: { userSearchPath?: boolean, connection?: Pick<pg.ClientConfig, "user" | "password"> } = {}):Promise<pg.Client> => {
        assertDbGeneration()
        const cf = getConfig()
        const clientOptions = { ...getClientConfig(cf), ...options.connection }
        const client = GuardClientErrors(new pg.Client(clientOptions), "single")
        // Connection failures (wrong password, unreachable) are kept apart from SET ROLE failures, so the upgrade CLI shows the real reason
        try {
            await client.connect()
            // Until closed, it is one of the connections AbandonAllDbWork cancels
            singleClients.add(client)
            client.once("end", () => { singleClients.delete(client) })
        } catch (e) {
            hintPasswordError(e)
            // Keep code (ECONNREFUSED, SQLSTATE): tile-server's status shows only the code, not the message that contains the target
            throw Object.assign(new Error(_.jsonStringify({
                position: "DB_HELPER",
                reason: "connect_failed",
                message: (e as any).message
            })), { code: (e as any)?.code })
        }
        try {
            const searchPath = options.userSearchPath ? null : systemSearchPathSql(cf)
            if (searchPath) {
                await client.query(searchPath)
            }
            if (role) {
                // SECURITY (identifiers): SET ROLE / SET SESSION ROLE are utility statements and take no bind parameters
                // ('SET SESSION ROLE $1' is a syntax error at run time), so the role is embedded escaped as an identifier.
                await client.query(`SET SESSION ROLE ${pg.escapeIdentifier(role)}`)
            }
            if (beginTransaction) {
                await client.query(BEGIN_SQL)
            }
        } catch (e) {
            // Close a connection whose preparation failed (otherwise it is left open)
            await client.end().catch(() => undefined)
            throw new Error(_.jsonStringify({
                position: "DB_HELPER",
                reason: "SET SESSION ROLE FAILED",
                message: (e as any).message
            }))
        }

        return client    
}

export const Client = async (beginTransaction = false): Promise<pg.PoolClient> => {
    assertDbGeneration()
    const ctx = current()
    const cf = getConfig()
    if (!ctx.pool) {
        const options = getPoolConfig()
        ctx.pool = trackBusy(new pg.Pool(options), "main", ctx)
    }

    const client = await connectPool(ctx.pool)
    try {
        await prepareClient(client, beginTransaction, cf)
    } catch (e) {
        // A connection whose preparation failed is in an unknown state, so it is discarded. Not releasing it would leak a pool slot
        // and make p.end() in Close and Reload wait forever
        client.release(true)
        throw e
    }
    return client
}

/** Prepares a connection the same way as Client (search_path, timezone, BEGIN) */
const prepareClient = async (client: pg.PoolClient, beginTransaction: boolean, cf: DBOptions) => {
    restoreQueryTimeout(client)
    // Both are session settings outside a transaction, so they go in one round trip. BEGIN is not mixed in:
    // a failing SET would cancel the BEGIN with it
    const settings = _.compact([systemSearchPathSql(cf), cf.timezone ? `SET TIMEZONE TO ${pg.escapeIdentifier(cf.timezone)}` : null])
    if (settings.length) {
        await client.query(settings.join("; "))
    }
    if (beginTransaction) {
        await client.query(BEGIN_SQL)
    }
}

/**
 * Pool load (this process only). With pgRole, the strict-mode login connection pool (RoleClient); without it, the shared pool (Client).
 * null if not created yet. tile-server's seed uses it to decide how many connections to use while leaving some for serving.
 */
export const PoolStats = (pgRole?: string | null): { max: number; inUse: number; waiting: number } | null => {
    const ctx = current()
    return poolStats(pgRole ? ctx.rolePools.get(pgRole) : ctx.pool)
}

/** Load of the render user's pool (RenderClient). null if not created yet */
export const RenderPoolStats = (): ReturnType<typeof PoolStats> => poolStats(current().renderPool)

const poolStats = (p: pg.Pool | undefined): { max: number; inUse: number; waiting: number } | null => {
    if (!p) { return null }
    return { max: p.options.max ?? 10, inUse: p.totalCount - p.idleCount, waiting: p.waitingCount }
}

/** Connection counts of pools (pg's totalCount, idleCount, waitingCount and max). Several pools are summed. null if none was created */
export type PoolCount = { total: number, idle: number, waiting: number, max: number }
const poolCount = (pools: (pg.Pool | undefined)[]): PoolCount | null => {
    const made = pools.filter((p): p is pg.Pool => !!p)
    if (_.isEmpty(made)) { return null }
    return made.reduce((acc, p) => ({
        total: acc.total + p.totalCount, idle: acc.idle + p.idleCount, waiting: acc.waiting + p.waitingCount, max: acc.max + (p.options.max ?? 10),
    }), { total: 0, idle: 0, waiting: 0, max: 0 })
}

/**
 * Pool counts of the current context (this process only; for tile-server's status). main: the shared pool (Client); render: the
 * render user; roles: strict-mode login connections (sum over pg_role pools); dedicated: dedicated pools (sum over purposes).
 * A steadily growing waiting count is the sign of congestion.
 */
export const PoolCounts = (): { main: PoolCount | null, render: PoolCount | null, roles: PoolCount | null, dedicated: PoolCount | null } => {
    const ctx = current()
    return {
        main: poolCount([ctx.pool]),
        render: poolCount([ctx.renderPool]),
        roles: poolCount([...ctx.rolePools.values()]),
        dedicated: poolCount([...ctx.dedicatedPools.values()]),
    }
}

/**
 * Borrows a connection from a dedicated pool for operations that hold a connection for long (REFRESH of materialized views and
 * the like), so they do not fill the shared pool (Client). Connection settings are the same as Client; only max differs.
 * If in-use plus waiting has reached max, returns null without waiting (the caller answers 429 or similar).
 * One pool per purpose name, rebuilt when max changes (the old pool closes once lent connections return; max may be exceeded
 * meanwhile). Counts only this process. Always null when max <= 0.
 */
export const TryDedicatedClient = async (name: string, max: number, beginTransaction = false): Promise<pg.PoolClient | null> => {
    assertDbGeneration()
    const ctx = current()
    const cf = getConfig()
    if (max <= 0) { return null }
    let p = ctx.dedicatedPools.get(name)
    if (p && p.options.max !== max) {
        void p.end().catch(e => console.warn("[DB_HELPER]", "dedicated pool end failed", name, (e as Error)?.message))
        p = undefined
    }
    if (!p) {
        p = trackBusy(new pg.Pool({ ...getPoolConfig(), max }), `dedicated:${name}`, ctx)
        ctx.dedicatedPools.set(name, p)
    }
    // pg-pool hands out an idle connection on the next tick (until then it counts in waitingCount), so in-use and waiting are summed.
    // connect() increases the counts in the same tick, so no other request can slip in between this check and connect()
    if (p.totalCount - p.idleCount + p.waitingCount >= max) { return null }
    const client = await connectPool(p)
    try {
        await prepareClient(client, beginTransaction, cf)
    } catch (e) {
        client.release(true)
        throw e
    }
    return client
}

const BROKEN = Symbol("kazamap:broken")
type BrokenMark = { [BROKEN]?: boolean }

/**
 * Marks a connection given up on midway (node-pg read timeout and the like). RollbackAndRelease discards it without waiting
 * for ROLLBACK; otherwise ROLLBACK would queue behind the abandoned statement and hold the response and the pool slot until
 * its own read timeout.
 */
export const MarkClientBroken = (client: pg.PoolClient | pg.Client): void => { (client as BrokenMark)[BROKEN] = true }

/**
 * SECURITY (SQL sandbox, resource limits): gives up on a connection after node-pg's read timeout. Marks it broken (it is discarded on
 * release) and cancels the statement still running in PG. Disconnecting alone is not enough: PG notices it through
 * client_connection_check_interval, which a statement can set to 0 the same way as statement_timeout (and PG13 and earlier lack it),
 * so abandoned statements would pile up in PG beyond the pool's size.
 * The cancel is not waited for, so the response and the pool slot are not held. Best effort: see sendCancelRequest for its limits.
 * Not for connections that are merely not to be reused (MarkClientBroken).
 */
export const AbandonClient = (client: pgClient): void => {
    MarkClientBroken(client)
    void CancelClientQuery(client).catch(() => undefined)
}

/**
 * SECURITY (session isolation): cleans up a connection that ran BEGIN through Client(true): ROLLBACK and return it to the pool.
 * If ROLLBACK fails, the connection is discarded (release(true)). SET LOCAL ROLE, READ ONLY, SET LOCAL search_path and the like
 * only revert when the transaction ends, so a connection that may still be in one is never handed to the next user.
 * After COMMIT, ROLLBACK succeeds with just a warning (no transaction), so the connection is returned.
 * After ROLLBACK, all session advisory locks are released: locks taken with pg_advisory_lock by user SQL, views or triggers survive
 * ROLLBACK, stay on the pooled connection and keep stealing kazamap's locks (refresh, scan, meta). kazamap itself uses only
 * transaction-level advisory locks, so releasing them at any time is safe.
 * RESET ALL as well: session settings changed by user code (SQL, triggers, view functions) with set_config(..., false)
 * (read only, statement_timeout, client_encoding and so on) survive on paths that COMMIT (cache table creation, imports, edits)
 * and would affect the next user of the pool. role is not covered by RESET ALL (confirmed on PG17: set_config('role', x, false)
 * survives), so RESET ROLE runs too. kazamap's own settings are set again on every borrow (search_path, timezone;
 * prepareClient, RoleClient) or are connection startup parameters (which RESET ALL returns to), so nothing is lost.
 * Session state that RESET ALL keeps is cleared too (temp tables, temp views, pg_temp functions, PREPARE, WITH HOLD cursors, LISTEN).
 * It survives paths that COMMIT, and pg_temp is implicitly first for table names, so a planted temp view would be read by the next
 * borrower (another user's query tab). kazamap uses neither named statements (node-pg's name) nor temp tables across borrows,
 * so clearing them costs nothing. DISCARD ALL cannot run inside a transaction (the implicit transaction of a multi-statement
 * query), so DISCARD TEMP and the rest are listed instead.
 * SET SESSION AUTHORIZATION is not reverted by RESET ALL or RESET ROLE either, so RESET SESSION AUTHORIZATION runs
 * (for setups where kazamap's connection user is a superuser and a user trigger on a committing path changed it).
 * kazamap must not use named statements (because of DEALLOCATE ALL): node-pg remembers them per connection
 * (connection.parsedStatements), so using them would fail with "prepared statement does not exist" after DEALLOCATE ALL.
 * The statements go in one round trip (no bound values, so it is a multi-statement simple query; they run in order, and if
 * ROLLBACK fails the rest does not run and it throws; statements after ROLLBACK run in autocommit as before).
 * A connection marked with MarkClientBroken (given up after a read timeout) is discarded without sending anything
 * (the abandoned statement still counts as running, so ROLLBACK would wait behind it).
 * When changing: keep every reset here, or user code can leak state to the next borrower.
 */
export const RollbackAndRelease = async (client: pg.PoolClient): Promise<void> => {
    if ((client as BrokenMark)[BROKEN]) {
        client.release(true)
        return
    }
    let broken = false
    try {
        await Query({ text: "ROLLBACK; RESET SESSION AUTHORIZATION; SELECT pg_catalog.pg_advisory_unlock_all(); RESET ALL; RESET ROLE; DISCARD TEMP; DEALLOCATE ALL; CLOSE ALL; UNLISTEN *" }, client)
    } catch (e) {
        broken = true
        console.warn("[DB_HELPER]", "ROLLBACK or advisory unlock failed; discarding the connection", (e as Error)?.message)
    }
    client.release(broken)
}

/**
 * expandSchema: false leaves $T{...} / ${schema} / ${prefix} unexpanded (for running user-written SQL as is; expanding would
 * rewrite even the insides of string literals and quoted identifiers in the user's SQL).
 * SECURITY (SQL): queryMode: "extended" sends with the extended protocol even without values (a node-pg feature, typed here since
 * @types/pg lacks it). The extended protocol accepts a single statement, so PG rejects SQL wrapping user SQL that turns into
 * several statements with `; COMMIT; ...`.
 */
export type QueryFuncConfig = (pg.QueryConfig | pg.QueryArrayConfig) & { expandSchema?: boolean, queryMode?: "extended" }
export type QueryFunc = {
    <T extends QueryResultRow = any>(config: QueryFuncConfig, client: pgClient | undefined, rawResponse: true): Promise<pgResult<T> | null>
    <T extends QueryResultRow = any>(config: QueryFuncConfig, client?: pgClient, rawResponse?: false | undefined): Promise<T[] | null>
}

/**
 * Wraps a PG error in the shared helper's form (JSON message, reason: query_error). Besides Query, paths that bypass Query
 * (readUserRows of the API's query tab) use the same form, so callers translate errors the same way (ToQueryError and so on).
 */
export const WrapQueryError = (e: unknown): Error => new Error(_.jsonStringify({
    position: "DB_HELPER",
    reason: "query_error",
    message: (e as Error)?.message,
    // SQLSTATE (57014 = statement_timeout and so on), kept so callers can branch on the kind of error
    code: (e as pg.DatabaseError)?.code,
    // For constraint violations (23xxx) and the like, so the UI can show which constraint or column (saving direct edits in the grid)
    constraint: (e as pg.DatabaseError)?.constraint,
    column: (e as pg.DatabaseError)?.column,
    // Position of a syntax error and the like (1-based character offset in the whole SQL; named pg_position because position holds
    // the origin's name) and the hint, both shown in the query tab's editor
    pg_position: (e as pg.DatabaseError)?.position,
    hint: (e as pg.DatabaseError)?.hint,
}))

export const Query:QueryFunc = async (config, client, rawResponse):Promise<any> => {
    let isClientCreated = false

    // Named statements (node-pg's name) are rejected: node-pg still remembers the name after DEALLOCATE ALL in RollbackAndRelease,
    // so the next borrower of the connection would get "prepared statement does not exist"
    if ((config as { name?: unknown }).name) {
        throw new Error(_.jsonStringify({
            position: "DB_HELPER",
            reason: "named_statement_not_supported",
        }))
    }

    // Expands $T{name} / ${schema} / ${prefix} with the system schema and prefix (idempotent),
    // so callers never hard-code the schema name and always write templates.
    if (config.expandSchema === false) {
        const { expandSchema: _expand, ...rest } = config
        config = rest as typeof config
    } else if (typeof (config as { text?: unknown })?.text === "string") {
        config = { ...config, text: ExpandSchema((config as { text: string }).text) } as typeof config
    }

    if (!client) {
        client = await Client()
        isClientCreated = true
    }

    try {
        const res = await client.query(config)
        return rawResponse ? res : res.rows ?? null
    } catch (e) {
        if (IsQueryReadTimeout(e)) { AbandonClient(client) }
        throw WrapQueryError(e)
    } finally {
        if (isClientCreated) {
            // Discard connections marked broken by a read timeout or disconnect
            (client as pg.PoolClient).release(!!(client as BrokenMark)[BROKEN])
        }
    }
}

export const Rows = <T extends QueryResultRow = any>(sql:string, values?:any, client?: pgClient): Promise<T[] | null> =>
    Query<T>({
        text: sql,
        values: _.castArray(values),
    }, client) as Promise<T[] | null>

export const First = async <T extends QueryResultRow = any>(sql:string, values?:any, client?: pgClient): Promise<T | null> =>
    _.first(await Rows<T>(sql, values, client)) as T | null

export const One = async (sql: string, values?: any, client?: pgClient): Promise<any> => {
    const rows = await Query({ 
        text: sql,
        values: _.castArray(values),
        rowMode: "array"
    }, client)
    return _.first(_.first(rows))
}

/** How user SQL runs: sql_mode in db.yaml. simple when omitted */
export const GetSqlMode = (): "simple" | "strict" => {
    return getConfig().sql_mode === "strict" ? "strict" : "simple"
}

/** Whether tile-server uses the layers' pg_roles (role_mode in db.yaml). switch when omitted. Unknown values give null (the caller treats it as a config error) */
export const GetRoleMode = (): "switch" | "ignore" | null => {
    const mode = getConfig().role_mode ?? "switch"
    return ["switch", "ignore"].includes(mode) ? mode : null
}

/**
 * SECURITY (authentication): whether strict mode may be combined with a keyless setup (TILE_SERVER_AUTH=none, a tenant's auth: none).
 * allow_keyless_strict in db.yaml; false when omitted.
 */
export const AllowsKeylessStrict = (): boolean => getConfig().allow_keyless_strict === true

/**
 * SECURITY (authentication): whether strict mode may be combined with a weak shared key (TILE_SERVER_API_KEY shorter than
 * 32 characters, or an example value). allow_weak_key in db.yaml; false when omitted.
 */
export const AllowsWeakKey = (): boolean => getConfig().allow_weak_key === true

/** Pairs of pg_role and login role name from roles in strict mode (for the startup check in shared/helpers/role_check.ts) */
export const RoleConnectionUsers = (): { pgRole: string, user: string }[] => {
    return Object.entries(getConfig().roles ?? {}).map(([pgRole, rc]) => ({ pgRole, user: (rc as DBRoleConnection | undefined)?.user || pgRole }))
}

/** Whether db.yaml has connection settings for the pg_role (strict mode) */
export const HasRoleConnection = (pgRole: string): boolean => {
    return Object.hasOwn(getConfig().roles ?? {}, pgRole)
}

/** Login role name of the pg_role in strict mode (null without connection settings) */
export const RoleConnectionUser = (pgRole: string): string | null => {
    const rc = (getConfig().roles ?? {})[pgRole] as DBRoleConnection | undefined
    return rc ? rc.user || pgRole : null
}

/**
 * Strict mode: borrows a login connection of the pg_role from a pool. null if roles in db.yaml has no connection settings for it.
 * Unlike kazamap's connection (Client), search_path is not changed (the role's default stays, since this connection runs user SQL).
 * Only timezone is aligned with Client, so the text form of dates does not depend on the connection.
 * (Describes RoleClient below.)
 */
/** Size of login connection pools when max_connection is omitted in roles ("base" means the same as the main pool; UseBasePoolMaxForRoles) */
let rolePoolDefaultMax: number | "base" = 2

/**
 * Makes the default size of login connection pools the same as the main pool (max in pool_options). tile-server calls it at startup:
 * in strict mode it runs tiles, seed and rebuilds of all layers of a pg_role on this pool, and with 2 connections a seed holding one
 * leaves only one for serving. The API keeps 2 (connections grow with roles x processes; raise max_connection in roles if needed).
 */
export const UseBasePoolMaxForRoles = () => { rolePoolDefaultMax = "base" }

export const RoleClient = async (pgRole: string, beginTransaction = false): Promise<pg.PoolClient | null> => {
    assertDbGeneration()
    const ctx = current()
    const cf = getConfig()
    const rc = (cf.roles ?? {})[pgRole] as DBRoleConnection | undefined
    if (!rc) { return null }
    let p = ctx.rolePools.get(pgRole)
    if (!p) {
        const base = getPoolConfig()
        p = newLoginPool(rc, rc.user || pgRole, rolePoolDefaultMax === "base" ? base.max ?? 10 : rolePoolDefaultMax, `role:${pgRole}`, ctx)
        ctx.rolePools.set(pgRole, p)
    }
    return prepareLoginClient(await connectPool(p), beginTransaction, cf)
}

/** Pool that signs in as a user other than the main one (roles, render). Omitted fields (host, port, database, ssl) follow the main config */
const newLoginPool = (rc: DBRoleConnection, user: string, defaultMax: number, label: string, ctx: DbContext): pg.Pool => {
    const base = getPoolConfig()
    return trackBusy(new pg.Pool({
        ...base,
        user,
        password: rc.password,
        host: rc.host ?? base.host,
        port: rc.port ?? base.port,
        database: rc.database ?? base.database,
        ssl: rc.ssl ?? base.ssl,
        max: _.toNumber(rc.max_connection) ?? defaultMax,
    }), label, ctx)
}

/** Prepares RoleClient and RenderClient connections (timezone, BEGIN; search_path is not changed) */
const prepareLoginClient = async (client: pg.PoolClient, beginTransaction: boolean, cf: DBOptions): Promise<pg.PoolClient> => {
    restoreQueryTimeout(client)
    try {
        if (cf.timezone) {
            await client.query(`SET TIMEZONE TO ${pg.escapeIdentifier(cf.timezone)}`)
        }
        if (beginTransaction) {
            await client.query(BEGIN_SQL)
        }
    } catch (e) {
        // A connection whose preparation failed is in an unknown state, so it is discarded
        client.release(true)
        throw e
    }
    return client
}

/**
 * Whether db.yaml has connection settings for tile-server's render user (`render`; not using it in strict mode is decided by the
 * caller, tile-server's layer_sql.ts). The key counts even when empty (`render:` alone, a YAML null, as when the lines below are
 * commented out): it is treated as missing user and reported with [SECURITY] at startup, instead of silently behaving as if omitted.
 */
export const HasRenderConnection = (): boolean => {
    return Object.hasOwn(getConfig(), "render")
}

/** Login role name of the render user (null without connection settings) */
export const RenderConnectionUser = (): string | null => {
    return _.trim(getConfig().render?.user) || null
}

/**
 * Passwords of the connection user and the render user (used by tile-server's `kazamap-tile tenant setup` only to create missing roles).
 * undefined when not written (nothing is created).
 */
export const LoginPasswordsForSetup = (): { user?: string, render?: string } => {
    const cf = getConfig()
    const of = (v: unknown): string | undefined => typeof v === "string" && v !== "" ? v : undefined
    return { user: of(cf.password), render: of(cf.render?.password) }
}

/**
 * Borrows a connection of tile-server's render user from a pool. Used to run user SQL in simple mode; built like RoleClient
 * (search_path unchanged, timezone aligned with Client, returned with RollbackAndRelease). Pool size is `max_connection`, or the same
 * as the main pool when omitted (all tiles, seeds and rebuilds of the process run on this pool).
 * SECURITY (connection choice): throws if `render` exists without `user`. tile-server does not call this without a user; it runs on
 * the main connection and reports with [SECURITY] at startup (renderUsable in layer_sql.ts), because in simple mode showing the map
 * comes first.
 */
export const RenderClient = async (beginTransaction = false): Promise<pg.PoolClient> => {
    assertDbGeneration()
    const ctx = current()
    const cf = getConfig()
    const user = RenderConnectionUser()
    if (!user) {
        throw new Error(_.jsonStringify({
            position: "DB_HELPER",
            reason: "invalid_config",
            message: "db.yaml render needs user",
        }))
    }
    if (!ctx.renderPool) {
        ctx.renderPool = newLoginPool(cf.render!, user, getPoolConfig().max ?? 10, "render", ctx)
    }
    return prepareLoginClient(await connectPool(ctx.renderPool), beginTransaction, cf)
}

/**
 * SECURITY (search_path): in strict mode, a login connection (already in BEGIN) for running SQL built by kazamap against user tables.
 * Unlike RoleClient, search_path is set to pg_catalog, pg_temp only, as for kazamap's connection (Client; SET LOCAL).
 * With the login role's default ("$user", public), a function with better-matching types placed in a schema others can CREATE in
 * would replace an unqualified function in kazamap's SQL. null without connection settings.
 */
export const RoleSystemClient = async (pgRole: string): Promise<pg.PoolClient | null> => {
    const client = await RoleClient(pgRole, true)
    if (!client) { return null }
    try {
        await UseSystemSearchPath(client)
    } catch (e) {
        await RollbackAndRelease(client)
        throw e
    }
    return client
}

/**
 * Connections borrowed right now (this process only). label is the pool (main, role:<pg_role>, render, dedicated:<purpose>);
 * pid is the backend pid. Used when changing the database connection to wait for running work to finish.
 */
export const BusyDbSessions = (): { label: string, pid: number | null }[] => {
    const ctx = current()
    return [...busyClients].filter(([, b]) => b.ctx === ctx).map(([client, { label }]) => ({ label, pid: (client as unknown as { processID?: number | null }).processID ?? null }))
}

/**
 * Sends a request to cancel the running statement (PostgreSQL's CancelRequest; like pg_cancel_backend, it makes that backend get
 * SIGINT) over a new TCP connection. Only the backend pid and the secret key received at connection time are needed, with no
 * authentication, so it works even after a password change when the old password no longer connects. true if sent
 * (whether the statement stopped is unknown).
 * CancelRequest is raw TCP without TLS, so pid and secret key travel in plain text. Whether it gets through with rds.force_ssl
 * or in front of a proxy is unverified.
 */
const sendCancelRequest = (host: string | undefined, port: number | undefined, pid: number, secretKey: number): Promise<boolean> =>
    new Promise(resolve => {
        const packet = Buffer.alloc(16)
        packet.writeInt32BE(16, 0)
        packet.writeInt32BE(80877102, 4)
        packet.writeInt32BE(pid, 8)
        packet.writeInt32BE(secretKey, 12)
        const target = host?.startsWith("/") ? { path: `${host}/.s.PGSQL.${port ?? 5432}` } : { host: host ?? "localhost", port: port ?? 5432 }
        let sent = false
        const socket = net.connect(target, () => {
            sent = true
            socket.end(packet)
        })
        socket.setTimeout(5000, () => socket.destroy())
        socket.on("error", () => undefined)
        socket.on("close", () => resolve(sent))
    })

/**
 * Cancels statements running on borrowed connections (the same cancel as pg_cancel_backend, sent with the connection's pid and
 * secret key: sendCancelRequest). No new connection as the same role is needed, so strict-mode login role pools and old pools
 * after a password change can be cancelled too. Returns the number of cancel requests sent. Connections are not closed
 * (callers return them on the cancelled statement's error).
 */
export const CancelBusyDbSessions = async (): Promise<number> => {
    const ctx = current()
    const sent = await Promise.all([...busyClients].filter(([, b]) => b.ctx === ctx).map(([client]) => CancelClientQuery(client)))
    return sent.filter(Boolean).length
}

/**
 * Cancels the statement running on one connection (sendCancelRequest; the single-connection version of CancelBusyDbSessions).
 * true if the cancel request was sent. Unlike pg_cancel_backend from another connection, membership in the target role is not
 * needed (kazamap_app can cancel strict-mode login connections).
 */
export const CancelClientQuery = (client: pgClient): Promise<boolean> => {
    const c = client as unknown as { processID?: number | null, secretKey?: number | null, host?: string, port?: number }
    if (!c.processID || _.isNil(c.secretKey)) { return Promise.resolve(false) }
    return sendCancelRequest(c.host, c.port, c.processID, c.secretKey)
}

/**
 * Detaches and closes a context's pools (main, role, render, dedicated). All are detached together, synchronously, before waiting.
 * Detaching main only after waiting for the others would let Client() and Query() arriving meanwhile keep using the old main pool,
 * splitting new requests between the old and the new database. pg-pool's end() waits until borrowed connections are returned.
 */
const closeContext = async (ctx: DbContext) => {
    const others = _.compact([...ctx.rolePools.values(), ...ctx.dedicatedPools.values(), ctx.renderPool])
    ctx.rolePools = new Map()
    ctx.renderPool = undefined
    ctx.dedicatedPools = new Map()
    const p = ctx.pool
    ctx.pool = undefined
    await Promise.all(others.map(o => o.end()))
    if (!p) { return }
    const tm = setTimeout(() => {
        console.warn("[DB_HELPER]", "pool.end() is taking long; a client may not have been released. Check code and force-terminate the app if needed.", ctx.tenantId)
    }, 3000).unref()
    await p.end()
    clearTimeout(tm)
}

/** Closes the pools of every context (tenant) when the process ends (no tenant context needed) */
export const Close = async () => {
    await Promise.all([...contexts.values()].map(ctx => closeContext(ctx)))
}

/**
 * Rereads the current context's (tenant's) config and rebuilds its pools (other tenants' contexts are not touched).
 * - sameTarget: still the same database (only user or password changed). The generation is not raised, so running jobs and
 *   requests continue, and new borrows use the new pool (row ids belong to the same database, so there is no reason to stop;
 *   stopping would leave seeds or exports cut by a password change in the in-progress state until the GC grace period).
 * - wait: false: does not wait for the old pools to close (until borrowed connections return); they close in the background.
 *   For tile-server's replacement: with tiles, seeds or strict-mode CTAS running without a timeout, PUT /setup would not finish and
 *   the API's wait limit would expire, leaving the API on the old database and tile-server later on the new one.
 *   Running statements finish on the old connections. The API waits (the default), since it waits for running work before switching.
 */
export const Reload = (opts: { sameTarget?: boolean, wait?: boolean } = {}): Promise<void> => reloadContext(current(), opts)

/**
 * Drops the current context's config and pools without rereading (db.yaml is read on next use). Used after the rollback of a
 * first setup removed db.yaml: otherwise the process would keep the config of the failed attempt (passwords of the app user and
 * login roles) and a retry in the same process would connect with old passwords to a database recreated with new ones.
 * Raises the generation (cached values are rebuilt too) and closes the old pools in the background without waiting.
 */
export const Forget = (): void => {
    const ctx = current()
    ctx.generation++
    ctx.config = undefined
    void closeContext(ctx).catch(e => console.warn("[DB_HELPER]", "closing the previous pools failed", ctx.tenantId, (e as Error)?.message))
}

/** Rereads a context's config and rebuilds its pools (Reload, ReplaceTenant) */
const reloadContext = async (ctx: DbContext, opts: { sameTarget?: boolean, wait?: boolean }): Promise<void> => {
    // Raise the generation first, so borrows arriving while waiting for the close are stopped before they use the new pool
    if (!opts.sameTarget) { ctx.generation++ }
    tenantStore.run(ctx, () => getConfig(true))
    const closing = closeContext(ctx)
    if (opts.wait === false) {
        void closing.catch(e => console.warn("[DB_HELPER]", "closing the previous pools failed", ctx.tenantId, (e as Error)?.message))
        return
    }
    await closing
}

/** Name of the current context's connection user (user in db.yaml) */
export const GetConnectionUser = (): string => getConfig().user!

/** Connection target of the current context, without the password (tile-server's GET /connection) */
export const GetConnectionTarget = (): { host: string | null, port: number, database: string | null, user: string | null } => {
    const cf = getConfig()
    return { host: cf.host ?? null, port: _.toNumber(cf.port) ?? 5432, database: cf.database ?? null, user: cf.user ?? null }
}

/**
 * SECURITY (tenant isolation): storage for values tied to the current context. Values read from the database and remembered
 * (type OIDs, the PostGIS schema, column lists) would leak across tenants in module variables (building SQL with another tenant's
 * OIDs), so keep them here. When the context's generation changes (Reload replaced the database), init rebuilds them (not for a
 * change of only user or password). Outside a context, the returned function falls back to default or throws, like current().
 */
export const TenantLocal = <T>(init: () => T): (() => T) => {
    const held = new WeakMap<DbContext, { generation: number, value: T }>()
    return () => {
        const ctx = current()
        const h = held.get(ctx)
        if (h && h.generation === ctx.generation) { return h.value }
        const value = init()
        held.set(ctx, { generation: ctx.generation, value })
        return value
    }
}

/** Name of the admin user (su_user) in db.yaml. null when not separated */
export const GetAdminUserName = (): string | null => {
    return _.trim((getConfig() as { su_user?: string }).su_user) || null
}

export const GetSystemSchemaName = (): string | null => getConfig().system_schema ?? null

/** Owner role of the current context (system_role in db.yaml, when the admin user and the app user are separate). null if none */
export const GetSystemRole = (): string | null => _.trim(getConfig().system_role) || null


export const GetSystemPrefix = (): string | null => getConfig().system_prefix ?? null

/**
 * First argument of the two-argument advisory lock form: [transaction.advisory_lock_class in app.yaml (null if none),
 * the namespace to hashtext instead]. The key space is shared by the whole database, so this avoids clashing with the user's
 * application locks and with other kazamap installs in the same database (another schema or prefix).
 * SQL takes it as `COALESCE($n::int, hashtext($n+1))` (AdvisoryLockArgs).
 */
export const AdvisoryLockClass = (): [number | null, string] => [
    (GetConfig<{ transaction?: { advisory_lock_class?: number } }>("app") || {}).transaction?.advisory_lock_class ?? null,
    `kazamap:${GetSystemSchemaName() ?? ""}:${GetSystemPrefix() ?? ""}`,
]

/**
 * Both arguments of a per-target advisory lock. Embed as `pg_advisory_xact_lock(${sql})` and append values.
 * The first argument is AdvisoryLockClass, the second hashtext(key). offset is the first $n (three are used).
 */
export const AdvisoryLockArgs = (key: string, offset = 1): { sql: string, values: [number | null, string, string] } => ({
    sql: `COALESCE($${offset}::int, pg_catalog.hashtext($${offset + 1}::text)), pg_catalog.hashtext($${offset + 2}::text)`,
    values: [...AdvisoryLockClass(), key],
})

// Detects SQL with templates, so only that goes through expansion
const SCHEMA_TOKEN = /\$T(?:_v\d+)?\{|\$\{schema\}|\$\{prefix\}/

/**
 * Whether the SQL contains templates ($T{...}, $T_v1{...} / ${schema} / ${prefix}).
 * SECURITY (SQL): Query passes the whole SQL through ExpandSchema, so SQL embedding user-derived (quoted) identifiers that contain
 * the same character sequence as a template would be rewritten inside the quotes and break.
 * Code building such SQL must reject it with this before running it.
 */
export const HasSchemaTemplate = (sql: string): boolean => SCHEMA_TOKEN.test(sql)

/**
 * Expands schema and table templates in SQL with system_schema / system_prefix.
 *
 *   $T{name}    -> "<schema>"."<prefix>name"   (identifiers escaped)
 *   $T_v1{name} -> "<schema>"."<prefix>name_v1" (tables whose shape changed per API version; tile-server's migrate/v1/).
 *                  $T_v0{name} is the same as $T{name}
 *   ${schema}   -> <schema>                     (raw, not escaped, for concatenations like ${schema}.func)
 *   ${prefix}   -> <prefix>                     (raw, for concatenating identifiers such as trigger names)
 *
 * migrate and runtime queries both use this function, so the rules are the same.
 * SQL without templates is returned as is (idempotent).
 * SECURITY (identifiers): ${schema} and ${prefix} are inserted raw, so system_schema and system_prefix must be trusted
 * configuration values, never user input.
 */
export const ExpandSchema = (sql: string): string => {
    if (!SCHEMA_TOKEN.test(sql)) { return sql }
    const schema = GetSystemSchemaName() ?? ""
    const prefix = GetSystemPrefix() ?? ""
    return sql
        .replace(/\$T(?:_v(\d+))?\{([^}]+)\}/g, (_m, version: string | undefined, name: string) =>
            `${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(prefix + name + (version && Number(version) > 0 ? `_v${Number(version)}` : ""))}`)
        // Replacements are passed as functions: as strings, $$, $&, $` and $' in a name would act as replacement patterns
        .replace(/\$\{schema\}/g, () => schema)
        .replace(/\$\{prefix\}/g, () => prefix)
}

export const ParseError = async (err: pg.DatabaseError, sql?: string, values?: any[]): Promise<object> => {
    
    const lines: string[] = []

    if (sql && err.position) {
        const pos = parseInt(err.position) - 1
        const before = sql.slice(0, pos)
        const lineNum = before.split('\n').length
        const col = pos - before.lastIndexOf('\n') - 1
        const errorLine = sql.split('\n')[lineNum - 1]

        lines.push(`  ${lineNum}: ${errorLine}`)
        lines.push(`  ${' '.repeat(String(lineNum).length + 2 + col)}^`)
    }
    
    return {
        text: `${lines.join('\n')}`,
        code: err.code,
        pos: err.position,
        message: err.message,
        hint: err.hint,
        detail: err.detail,
        sql,
        values,
    }
}