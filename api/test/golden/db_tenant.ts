// Golden test for the DB helper's tenant context and per-tenant pool sets.
//
// With two sets, db.yaml's default and b (another DB on the same PG registered with RegisterTenant), it checks that
// the DB, connection user, schema expansion, timezone and pool are separate per context (RunInTenant), that the context continues across promises and timers,
// that the connection-target generation (RunInDbGeneration, Reload) and borrowed connections (BusyDbSessions) are per set,
// that after RequireTenantContext touching the DB without a context throws (fail closed), and that Close closes every set.
// The result is compared with db_tenant.golden.json.
//
//   cd api && npx tsx test/golden/db_tenant.ts

import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "db_tenant.golden.json")

const B_DB = "golden_dbt_b"
const B_USER = "golden_dbt_b"
const B_PASSWORD = "golden_dbt_b_pw"

setupConfig({}, { timezone: "UTC", pool_options: { max_connection: 2 } })

const {
    BusyDbSessions, Client, Close, CurrentTenant, DbSwitchedSinceStart, ExpandSchema, First, PoolStats, Query, RegisterTenant,
    Reload, RequireTenantContext, RunInDbGeneration, RunInTenant,
} = await import("kazamap-shared/helpers/db")

const result: Record<string, unknown> = {}
const su = new URL(SUPERUSER_URL)

/** The reason (the DB_HELPER JSON) if it throws, otherwise the value */
const reasonOf = async <T>(fn: () => T | Promise<T>): Promise<T | string> => {
    try {
        return await fn()
    } catch (e) {
        return `throws ${(_.parseJSON((e as Error).message) as { reason?: string } | null)?.reason ?? (e as Error).message}`
    }
}

/** Where the DB of the current context is connected */
const whereAmI = () => First<{ db: string, usr: string, tz: string, sp: string }>(
    "SELECT current_database() AS db, current_user AS usr, current_setting('TimeZone') AS tz, current_setting('search_path') AS sp")

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
try {
    await admin.query(resetSql(["golden_owner"]))
    await admin.query(`DROP DATABASE IF EXISTS ${B_DB} WITH (FORCE)`)
    await admin.query(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${B_USER}') THEN CREATE ROLE ${B_USER} LOGIN; END IF; END $$`)
    await admin.query(`ALTER ROLE ${B_USER} LOGIN NOSUPERUSER PASSWORD '${B_PASSWORD}'`)
    await admin.query(`CREATE DATABASE ${B_DB} OWNER ${B_USER}`)

    RegisterTenant("b", {
        host: su.hostname,
        port: Number(su.port || 5432),
        user: B_USER,
        password: B_PASSWORD,
        database: B_DB,
        system_schema: "dbt_sys",
        system_prefix: "p_",
        timezone: "Asia/Tokyo",
        pool_options: { max_connection: 3 },
    } as any)

    // ---- 1. With no context it is default (as before) ----
    result["01 without a context, default"] = {
        "CurrentTenant": CurrentTenant(),
        "connected to": await whereAmI(),
        "expansion of $T{}": ExpandSchema("$T{layers}"),
        "pool max": PoolStats()?.max ?? null,
    }

    // ---- 2. RunInTenant("b") is b's set ----
    result["02 RunInTenant(b)"] = await RunInTenant("b", async () => ({
        "CurrentTenant": CurrentTenant(),
        "connected to": await whereAmI(),
        "expansion of $T{}": ExpandSchema("$T{layers}"),
        "pool max": PoolStats()?.max ?? null,
    }))
    result["02 RunInTenant(default)"] = await RunInTenant("default", async () => ({
        "CurrentTenant": CurrentTenant(),
        "connected to": (await whereAmI())?.db,
    }))

    // ---- 3. The context continues across await and timers, and does not mix when run side by side ----
    result["03 the context continues"] = await RunInTenant("b", async () => {
        await new Promise(r => setTimeout(r, 20))
        const afterTimer = (await whereAmI())?.db
        const viaCallback = await new Promise(resolve => setImmediate(() => { void whereAmI().then(w => resolve(w?.db)) }))
        return { "after setTimeout": afterTimer, "inside setImmediate": viaCallback }
    })
    const interleaved = await Promise.all(_.range(6).map(i =>
        RunInTenant(i % 2 ? "b" : "default", async () => {
            // Sleep alternately to swap the order in which pool connections are returned
            const r = await First<{ db: string }>("SELECT current_database() AS db, pg_sleep($1)", [(6 - i) * 0.02])
            return `${CurrentTenant()}=${r?.db}`
        })))
    result["03 run side by side"] = interleaved

    // ---- 4. Unknown tenant, registering again ----
    result["04 unknown tenant, re-registering"] = {
        "RunInTenant(nope)": await reasonOf(() => RunInTenant("nope", () => "ran")),
        "RegisterTenant(default)": await reasonOf(() => RegisterTenant("default", {} as any)),
        "RegisterTenant(b) again": await reasonOf(() => RegisterTenant("b", {} as any)),
    }

    // ---- 5. The connection-target generation is per set (Reload of default does not stop b's jobs; default's jobs get db_switched) ----
    {
        let open!: () => void
        const gate = new Promise<void>(r => { open = r })
        const defaultJob = RunInDbGeneration(async () => {
            await gate
            return { "DbSwitchedSinceStart": DbSwitchedSinceStart(), "borrow": await reasonOf(async () => (await whereAmI())?.db) }
        })
        const bJob = RunInTenant("b", () => RunInDbGeneration(async () => {
            await gate
            return { "DbSwitchedSinceStart": DbSwitchedSinceStart(), "borrow": await reasonOf(async () => (await whereAmI())?.db) }
        }))
        await Reload()
        const pools = {
            "default pool (before recreating)": PoolStats(),
            "b pool (remains)": RunInTenant("b", () => PoolStats()?.max ?? null),
        }
        open()
        result["05 generations are per tenant"] = { ...pools, "default job": await defaultJob, "b job": await bJob }
    }

    // ---- 6. Borrowed connections count only the current set ----
    {
        const held = await RunInTenant("b", () => Client())
        try {
            result["06 BusyDbSessions"] = {
                "from default": BusyDbSessions().map(s => s.label),
                "from b": RunInTenant("b", () => BusyDbSessions().map(s => s.label)),
            }
        } finally {
            held.release()
        }
    }

    // ---- 7. After RequireTenantContext, touching the DB without a context throws ----
    RequireTenantContext()
    result["07 RequireTenantContext"] = {
        "CurrentTenant": CurrentTenant(),
        "Query without a context": await reasonOf(() => Query({ text: "SELECT 1 AS one" })),
        "expansion of $T{} without a context": await reasonOf(() => ExpandSchema("$T{layers}")),
        "RunInDbGeneration without a context": await reasonOf(() => RunInDbGeneration(() => "ran")),
        "expansion of SQL without $T{} and without a context (does not touch the DB)": ExpandSchema("SELECT 1"),
        "inside RunInTenant(default)": await RunInTenant("default", async () => (await whereAmI())?.db),
        "inside RunInTenant(b)": await RunInTenant("b", async () => (await whereAmI())?.db),
    }

    // ---- 8. Close closes every set (no context needed) ----
    await Close()
    result["08 Close"] = {
        "default pool": RunInTenant("default", () => PoolStats()),
        "b pool": RunInTenant("b", () => PoolStats()),
    }
} finally {
    await Close()
    await admin.query(`DROP DATABASE IF EXISTS ${B_DB} WITH (FORCE)`).catch(() => undefined)
    await admin.end()
}

compareGolden(GOLDEN_PATH, result)
