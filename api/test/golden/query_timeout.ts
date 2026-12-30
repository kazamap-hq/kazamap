// Golden test for the client-side query_timeout and the statement_timeout that the guard lengthens.
//
// With db.yaml settings that shorten statement_timeout_sec and pool_options.query_timeout_sec, checks that a connection whose statement_timeout was lengthened by GuardTransaction
// is not cut off by node-pg, that a connection without a guard is cut off as before, and that the lengthened query_timeout is restored the next time it is borrowed.
// Results are compared with query_timeout.golden.json.
//
//   cd api && npx tsx test/golden/query_timeout.ts

import _ from "ansuko"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "query_timeout.golden.json")

// Use a single connection in the pool and borrow the same one again (to see whether the lengthened query_timeout is restored)
setupConfig({}, { statement_timeout_sec: 1, pool_options: { max_connection: 1 } })

const { Client, Close, Reload, Query, RollbackAndRelease } = await import("kazamap-shared/helpers/db")
const { GuardTransaction } = await import("@src/manager/db_guard")
const { RunUserQuery, SplitUserSql } = await import("@src/manager/query_run")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")

const dbConfig = GetConfig("db") as Record<string, any>
const result: Record<string, unknown> = {}

/** Sleeps 1.5 seconds (longer than the 1 second of statement_timeout_sec and query_timeout_sec). The guard is "scan" (statement_timeout 120s) or "rows" (10s) */
const sleep = async (guard: "scan" | "rows" | null) => {
    const client = await Client(true)
    let broken = false
    try {
        if (guard) { await GuardTransaction(client, guard, undefined) }
        await Query({ text: "SELECT pg_sleep(1.5)" }, client)
        return "ok"
    } catch (e) {
        const err = _.parseJSON((e as Error).message) as { code?: string, message?: string } | null
        // The cutoff by node-pg is still running in PG, so the connection is discarded
        broken = !err?.code
        return err?.code ? `PG ${err.code}` : `client: ${err?.message ?? (e as Error).message}`
    } finally {
        if (broken) { client.release(true) } else { await RollbackAndRelease(client) }
    }
}

/** The client-side query_timeout of the connection just borrowed from the pool */
const queryTimeout = async () => {
    const client = await Client()
    try {
        return (client as unknown as { connectionParameters: { query_timeout?: number } }).connectionParameters.query_timeout ?? null
    } finally {
        client.release()
    }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
try {
    await admin.query(resetSql(["golden_owner"]))

    // ---- 1. statement_timeout_sec: 1 (goes into both PG's statement_timeout and query_timeout) ----
    result["01 statement_timeout_sec"] = {
        "query_timeout is statement_timeout + 5 seconds": await queryTimeout(),
        "no guard -> PG cuts off first (57014)": await sleep(null),
        "guarded (scan: 120s) -> not cut off": await sleep("scan"),
        "restored when borrowed next": await queryTimeout(),
        "no guard after restore -> 57014": await sleep(null),
    }

    // ---- 2. pool_options.query_timeout_sec: 1 (client side only; no PG statement_timeout) ----
    delete dbConfig.statement_timeout_sec
    dbConfig.pool_options = { max_connection: 1, query_timeout_sec: 1 }
    await Reload()
    result["02 pool_options.query_timeout_sec"] = {
        "query_timeout": await queryTimeout(),
        "no guard -> node-pg cuts off": await sleep(null),
        "guarded (scan: 120s) -> not cut off": await sleep("scan"),
        "guarded (rows: 10s) -> not cut off": await sleep("rows"),
        "restored when borrowed next": await queryTimeout(),
        "no guard after restore -> node-pg cuts off": await sleep(null),
    }

    // ---- 3. no query_timeout timer is left after the query tab (readUserRows) (this was checked when pg-cursor was used; now it is cleared by the callback) ----
    {
        const timers = () => process.getActiveResourcesInfo().filter(r => r === "Timeout").length
        const client = await Client(true)
        try {
            const before = timers()
            const run = async (sql: string) => {
                await Query({ text: "SAVEPOINT q" }, client)
                const r = await RunUserQuery(client, await SplitUserSql(sql), 100, null)
                    .then(r => `${r.rows.length} rows`)
                    .catch((e: { detail?: { code?: string } }) => `error ${e.detail?.code ?? "?"}`)
                await Query({ text: "ROLLBACK TO SAVEPOINT q" }, client)
                return r
            }
            result["03 timers after the query tab"] = {
                "read to the end": await run("SELECT g FROM generate_series(1, 10) g"),
                "stopped at the limit": await run("SELECT g FROM generate_series(1, 1000) g"),
                "error midway": await run("SELECT 1 / (g - 5) FROM generate_series(1, 10) g"),
                "number of leftover timers": timers() - before,
            }
        } finally {
            await RollbackAndRelease(client)
        }
    }

    // ---- 4. reasons for 57014 in the query tab: a timeout is statement_timeout, being stopped (CancelRequest from a DB connection switch, etc.) is canceled ----
    dbConfig.pool_options = { max_connection: 1 }
    await Reload()
    {
        const client = await Client(true)
        try {
            const run = async (sql: string, cancelAfterMs?: number) => {
                await Query({ text: "SAVEPOINT q" }, client)
                const pid = (client as unknown as { processID: number }).processID
                const timer = cancelAfterMs === undefined ? null
                    : setTimeout(() => { admin.query("SELECT pg_catalog.pg_cancel_backend($1)", [pid]).catch(() => undefined) }, cancelAfterMs)
                const r = await RunUserQuery(client, await SplitUserSql(sql), 100, null)
                    .then(r => `${r.rows.length} rows`)
                    .catch((e: { reason?: string, statusCode?: number }) => `${e.reason ?? "?"} ${e.statusCode ?? "?"}`)
                if (timer) { clearTimeout(timer) }
                await Query({ text: "ROLLBACK TO SAVEPOINT q" }, client)
                return r
            }
            await Query({ text: "SET LOCAL statement_timeout = '500ms'" }, client)
            const timedOut = await run("SELECT pg_sleep(1.5)")
            await Query({ text: "SET LOCAL statement_timeout = 0" }, client)
            result["04 reasons for 57014 in the query tab"] = {
                "timed out": timedOut,
                "stopped": await run("SELECT pg_sleep(3)", 300),
            }
        } finally {
            await RollbackAndRelease(client)
        }
    }

    // ---- 5. a statement that disables statement_timeout at plan time (an IMMUTABLE set_config, which per-row set_config does not do)
    // is still cut off by the client-side query_timeout, even though db.yaml configures neither statement_timeout_sec nor query_timeout_sec ----
    await admin.query(`CREATE OR REPLACE FUNCTION public.kz_gold_off() RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM set_config('statement_timeout', '0', true); RETURN 'x'; END $$`)
    await admin.query("GRANT EXECUTE ON FUNCTION public.kz_gold_off() TO PUBLIC")
    // A short guard statement_timeout via app.yaml, so the backstop (statement_timeout + 5s margin) fires quickly
    setupConfig({ transaction: { query: { statement_timeout: "500ms" } } }, { pool_options: { max_connection: 1 } })
    // A changed app.yaml is only looked at again after CONFIG_RECHECK_MS, so force the reread (otherwise the default 30s applies)
    GetConfig("app", true)
    await Reload()
    {
        const client = await Client(true)
        try {
            await GuardTransaction(client, "query", undefined)
            const guardedTimeout = (client as unknown as { connectionParameters: { query_timeout?: number } }).connectionParameters.query_timeout ?? null
            // No savepoint: after the cutoff the connection is discarded, and a ROLLBACK would wait behind the statement still running in PG
            const startedAt = performance.now()
            const cutOff = await RunUserQuery(client, await SplitUserSql("SELECT public.kz_gold_off(), pg_sleep(8)"), 100, null)
                .then(r => `${r.rows.length} rows`)
                .catch((e: { reason?: string, statusCode?: number }) => `${e.reason ?? "?"} ${e.statusCode ?? "?"}`)
            const elapsedMs = performance.now() - startedAt
            result["05 IMMUTABLE set_config cannot disable the read timeout"] = {
                // The backstop is installed even with no db.yaml query_timeout (was null before the fix)
                "query_timeout under the guard (500ms + 5s margin)": guardedTimeout,
                // Disabling statement_timeout from an IMMUTABLE function (folded at plan time) no longer runs unbounded
                "IMMUTABLE set_config then pg_sleep(8) -> cut off": cutOff,
                // PG would cut off at 500ms. Later than that means its timeout really was disabled and node-pg made the cut
                "cut off by node-pg, not by PG": elapsedMs > 5000 && elapsedMs < 7500,
            }
        } finally {
            await RollbackAndRelease(client)
            await admin.query("DROP FUNCTION IF EXISTS public.kz_gold_off()")
        }
    }

    // ---- 6. a statement that also disables client_connection_check_interval, so PG does not notice the disconnect: the cutoff cancels it,
    // on the query tab's path (RunUserQuery) and on the shared Query path ----
    await admin.query(`CREATE OR REPLACE FUNCTION public.kz_gold_off_all() RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN PERFORM set_config('statement_timeout', '0', true); PERFORM set_config('client_connection_check_interval', '0', true); RETURN 'x'; END $$`)
    await admin.query("GRANT EXECUTE ON FUNCTION public.kz_gold_off_all() TO PUBLIC")
    setupConfig({ transaction: { query: { statement_timeout: "500ms" } } }, { pool_options: { max_connection: 2 } })
    GetConfig("app", true)
    await Reload()
    try {
        const sql = "SELECT public.kz_gold_off_all(), pg_sleep(60)"
        const abandon = async (run: (client: Awaited<ReturnType<typeof Client>>) => Promise<unknown>) => {
            const client = await Client(true)
            const pid = (client as unknown as { processID: number }).processID
            let cutOff = "not cut off"
            try {
                await GuardTransaction(client, "query", undefined)
                await run(client)
            } catch (e) {
                const err = e as { reason?: string, message: string }
                cutOff = err.reason ?? (_.parseJSON(err.message) as { message?: string } | null)?.message ?? err.message
            } finally {
                await RollbackAndRelease(client)
            }
            // The cancel is not waited for, so give PG a moment (far less than the 60 seconds of the statement)
            for (let i = 0; i < 30; i++) {
                const { rowCount } = await admin.query("SELECT 1 FROM pg_catalog.pg_stat_activity WHERE pid = $1", [pid])
                if (!rowCount) { return `${cutOff}, backend gone` }
                await new Promise(r => setTimeout(r, 100))
            }
            await admin.query("SELECT pg_catalog.pg_terminate_backend($1)", [pid])
            return `${cutOff}, backend still running`
        }
        const statements = await SplitUserSql(sql)
        const [queryTab, shared] = await Promise.all([
            abandon(client => RunUserQuery(client, statements, 100, null)),
            // Extended protocol: with the simple protocol the timeout stays armed through planning, so PG cuts off by itself
            abandon(client => Query({ text: sql, queryMode: "extended" }, client)),
        ])
        result["06 the abandoned statement is cancelled in PG"] = { "query tab": queryTab, "shared Query": shared }
    } finally {
        await admin.query("DROP FUNCTION IF EXISTS public.kz_gold_off_all()")
    }
} finally {
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
