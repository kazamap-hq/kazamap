// Golden test for MVIEW REFRESH (POST / GET /tables/:uid/refresh and refresh in GET /tables/:uid).
//
// Creates schema golden_rf in the test DB (kazamap_golden), scans it, and REFRESHes while switching the effective role.
// REFRESH is asynchronous, so after a POST wait with GET until it finishes. Results are compared with tables_refresh.golden.json.
//
//   cd api && npm run test:golden
//
// Times are not kept in the golden (reduced to presence). At the end golden_rf is dropped and the added role memberships are removed.

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_refresh.golden.json")
// Fixed so that the test can hold the same advisory lock when checking "another instance is REFRESHing".
const LOCK_CLASS = 4243

setupConfig({ transaction: { advisory_lock_class: LOCK_CLASS } })

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Get: GetConfig } = await import("kazamap-shared/helpers/config")

const ROLES = ["golden_owner", "golden_maint", "golden_reader", "golden_blind"]
const MEMBERSHIP = ["golden_owner", "golden_maint", "golden_reader", "golden_blind"]

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_rf CASCADE;
DO $$
DECLARE r text;
BEGIN
    FOREACH r IN ARRAY ARRAY[${MEMBERSHIP.map(r => `'${r}'`).join(",")}] LOOP
        IF EXISTS (SELECT 1 FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles u ON u.oid = m.member
                   WHERE g.rolname = r AND u.rolname = 'kazamap_app') THEN
            EXECUTE format('REVOKE %I FROM kazamap_app', r);
        END IF;
    END LOOP;
END $$;
`

const SETUP_SQL = `
CREATE SCHEMA golden_rf AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_rf TO kazamap_app, golden_maint, golden_reader;
SET ROLE golden_owner;
CREATE TABLE golden_rf.base (id int PRIMARY KEY, v text);
INSERT INTO golden_rf.base VALUES (1, 'a'), (2, 'b'), (3, 'c');
-- UNIQUE index on plain columns -> CONCURRENTLY
CREATE MATERIALIZED VIEW golden_rf.uniq AS SELECT id, v FROM golden_rf.base;
CREATE UNIQUE INDEX ON golden_rf.uniq (id);
-- no UNIQUE index -> ACCESS EXCLUSIVE
CREATE MATERIALIZED VIEW golden_rf.nouniq AS SELECT id, v FROM golden_rf.base;
-- UNIQUE indexes on an expression or with a WHERE clause cannot be used for CONCURRENTLY
CREATE MATERIALIZED VIEW golden_rf.expr AS SELECT id, v FROM golden_rf.base;
CREATE UNIQUE INDEX ON golden_rf.expr ((id + 0));
CREATE UNIQUE INDEX ON golden_rf.expr (id) WHERE id > 0;
-- WITH NO DATA (not populated) -> CONCURRENTLY is unavailable
CREATE MATERIALIZED VIEW golden_rf.empty AS SELECT id, v FROM golden_rf.base WITH NO DATA;
CREATE UNIQUE INDEX ON golden_rf.empty (id);
-- slow (1 second); used to check the running state and timeouts
CREATE MATERIALIZED VIEW golden_rf.slow AS SELECT b.id FROM golden_rf.base b CROSS JOIN (SELECT pg_sleep(1)) s;
-- renamed after the scan
CREATE MATERIALIZED VIEW golden_rf.renamed AS SELECT id FROM golden_rf.base;
CREATE VIEW golden_rf.v AS SELECT id FROM golden_rf.base;
GRANT SELECT ON ALL TABLES IN SCHEMA golden_rf TO kazamap_app, golden_maint, golden_reader;
GRANT MAINTAIN ON golden_rf.uniq TO golden_maint;
RESET ROLE;
GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
`

const OWNER = "golden_owner"
const MAINT = "golden_maint"
const READER = "golden_reader"
const BLIND = "golden_blind"

const call = async (method: "get_index" | "post_index" | "post_scan", pgRole: string | null, routePath: string[] = []) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data: {}, queryString: {} }, { userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const appConfig = GetConfig("app") as Record<string, any>

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}

/** Times are reduced to presence only. */
const shape = (s: any) => s && typeof s === "object" && "status" in s
    ? { ...s, started_at: s.started_at ? "<time>" : null, finished_at: s.finished_at ? "<time>" : null }
    : s

const post = async (pgRole: string | null, table: string) => {
    const res = await call("post_index", pgRole, [uidOf(table), "refresh"])
    return res.status === 202 ? { status: 202, ...shape(res.body.rows[0]) } : { status: res.status, reason: res.body?.reason ?? null }
}
const status = async (pgRole: string | null, table: string) => {
    const res = await call("get_index", pgRole, [uidOf(table), "refresh"])
    return res.status === 200 ? shape(res.body.rows[0]) : { status: res.status }
}
/** Waits until it is no longer running (at most 10 seconds). */
const settle = async (pgRole: string | null, table: string) => {
    for (let i = 0; i < 100; i++) {
        const s = await status(pgRole, table)
        if (s.status !== "running") { return s }
        await new Promise(r => setTimeout(r, 100))
    }
    throw new Error(`refresh did not finish: ${table}`)
}
const refreshInfo = async (pgRole: string | null, table: string) => {
    const res = await call("get_index", pgRole, [uidOf(table)])
    return res.status === 200 ? res.body.rows[0].refresh : { status: res.status }
}
const advisoryLocks = async () =>
    Number((await admin.query("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::oid", [LOCK_CLASS])).rows[0].count)

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    const scan = await call("post_scan", null)
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan.body)}`) }
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_rf'`))
        .rows.map(r => [r.name, r.uid]))

    // ---- 1. refresh in GET /tables/:uid (for the UI) ----
    result["01 refresh in the detail"] = {
        "uniq: owner": await refreshInfo(OWNER, "golden_rf.uniq"),
        "uniq: role granted MAINTAIN": await refreshInfo(MAINT, "golden_rf.uniq"),
        "uniq: SELECT only": await refreshInfo(READER, "golden_rf.uniq"),
        "uniq: kazamap_app (neither owner nor MAINTAIN)": await refreshInfo(null, "golden_rf.uniq"),
        "nouniq: owner (no UNIQUE index)": await refreshInfo(OWNER, "golden_rf.nouniq"),
        "expr: owner (only expression / WHERE UNIQUE indexes)": await refreshInfo(OWNER, "golden_rf.expr"),
        "empty: owner (WITH NO DATA)": await refreshInfo(OWNER, "golden_rf.empty"),
        "base (table)": await refreshInfo(OWNER, "golden_rf.base"),
        "v (VIEW)": await refreshInfo(OWNER, "golden_rf.v"),
    }

    // ---- 2. REFRESH and the result is reflected ----
    await admin.query("INSERT INTO golden_rf.base VALUES (4, 'd')")
    const count = async (mv: string) => Number((await admin.query(`SELECT count(*) FROM golden_rf.${mv}`)).rows[0].count)
    result["02 REFRESH"] = {
        "GET (not run yet)": await status(OWNER, "golden_rf.uniq"),
        "uniq: owner -> 202 (CONCURRENTLY)": await post(OWNER, "golden_rf.uniq"),
        "uniq: finished": await settle(OWNER, "golden_rf.uniq"),
        "uniq: row count (the 4th row is included)": await count("uniq"),
        "uniq: MAINTAIN -> 202": await post(MAINT, "golden_rf.uniq"),
        "uniq: MAINTAIN finished": await settle(MAINT, "golden_rf.uniq"),
        "nouniq: owner -> 202 (not CONCURRENTLY)": await post(OWNER, "golden_rf.nouniq"),
        "nouniq: finished": await settle(OWNER, "golden_rf.nouniq"),
        "nouniq: row count": await count("nouniq"),
        "empty: owner -> 202 (not CONCURRENTLY because not populated)": await post(OWNER, "golden_rf.empty"),
        "empty: finished": await settle(OWNER, "golden_rf.empty"),
        "empty: detail afterwards (populated, CONCURRENTLY possible)": await refreshInfo(OWNER, "golden_rf.empty"),
        "no advisory lock remains once finished": await advisoryLocks(),
    }

    // ---- 3. Rejections ----
    await admin.query("ALTER MATERIALIZED VIEW golden_rf.renamed RENAME TO renamed2")
    result["03 rejections"] = {
        "SELECT only -> 403": await post(READER, "golden_rf.uniq"),
        "kazamap_app → 403": await post(null, "golden_rf.uniq"),
        "MAINTAIN on uniq only -> 403 for nouniq": await post(MAINT, "golden_rf.nouniq"),
        "invisible role -> 404": await post(BLIND, "golden_rf.uniq"),
        "GET by invisible role -> 404": await status(BLIND, "golden_rf.uniq"),
        "table -> 400": await post(OWNER, "golden_rf.base"),
        "VIEW → 400": await post(OWNER, "golden_rf.v"),
        "renamed -> 409": await post(OWNER, "golden_rf.renamed"),
        "unknown uid -> 404": (await call("post_index", OWNER, ["NO-SUCH-UID", "refresh"])).status,
        "extra path -> 404": (await call("post_index", OWNER, [uidOf("golden_rf.uniq"), "refresh", "x"])).status,
        "no advisory lock remains": await advisoryLocks(),
    }

    // ---- 4. While running (double-run prevention, another instance) ----
    const started = await post(OWNER, "golden_rf.slow")
    await new Promise(r => setTimeout(r, 200))
    const activity = (await admin.query(`
        SELECT usename, application_name, query FROM pg_stat_activity WHERE application_name LIKE 'kazamap:refresh:%'`)).rows
    result["04 running"] = {
        "slow: 202": started,
        "again while running -> 409": await post(OWNER, "golden_rf.slow"),
        "GET while running": await status(READER, "golden_rf.slow"),
        "another MVIEW can run (the key is per MVIEW)": await post(OWNER, "golden_rf.nouniq"),
        "pg_stat_activity (login role and application_name)": activity,
        "slow: finished": await settle(OWNER, "golden_rf.slow"),
        "nouniq: finished": await settle(OWNER, "golden_rf.nouniq"),
    }
    // A REFRESH in another instance (not in this process's memory) is detected through pg_locks.
    const other = new pg.Client({ connectionString: SUPERUSER_URL })
    await other.connect()
    try {
        await other.query("SELECT pg_advisory_lock($1, hashtext($2))", [LOCK_CLASS, `refresh:${uidOf("golden_rf.uniq")}`])
        result["04 running"] = {
            ...result["04 running"] as object,
            "running in another instance: GET": await status(OWNER, "golden_rf.uniq"),
            "running in another instance: POST -> 409": await post(OWNER, "golden_rf.uniq"),
            // The lock is taken only after it is known to be visible, so a role that cannot see it cannot tell whether it is running (404, not 409).
            "running in another instance: POST by invisible role -> 404": await post(BLIND, "golden_rf.uniq"),
        }
        await other.query("SELECT pg_advisory_unlock($1, hashtext($2))", [LOCK_CLASS, `refresh:${uidOf("golden_rf.uniq")}`])
        result["04 running"] = { ...result["04 running"] as object, "previous result once released": await status(OWNER, "golden_rf.uniq") }
    } finally {
        await other.end()
    }

    // ---- 5. Failures (timeout, lock wait) ----
    appConfig.transaction = { ...appConfig.transaction, refresh: { statement_timeout: "300ms" } }
    const timeoutStart = await post(OWNER, "golden_rf.slow")
    const timeoutEnd = await settle(OWNER, "golden_rf.slow")
    appConfig.transaction = { ...appConfig.transaction, refresh: { lock_timeout: "300ms" } }
    const holder = new pg.Client({ connectionString: SUPERUSER_URL })
    await holder.connect()
    let lockStart: unknown
    let lockEnd: unknown
    try {
        // A transaction where the user's app reads the MVIEW (ACCESS SHARE): a REFRESH without CONCURRENTLY waits for ACCESS EXCLUSIVE.
        await holder.query("BEGIN; SELECT count(*) FROM golden_rf.nouniq")
        lockStart = await post(OWNER, "golden_rf.nouniq")
        lockEnd = await settle(OWNER, "golden_rf.nouniq")
        await holder.query("ROLLBACK")
    } finally {
        await holder.end()
    }
    delete appConfig.transaction.refresh
    result["05 failures"] = {
        "statement_timeout: 202": timeoutStart,
        "statement_timeout: result": timeoutEnd,
        "lock wait: 202": lockStart,
        "lock wait: result": lockEnd,
        "no advisory lock remains after a failure": await advisoryLocks(),
        "can run after a failure": await post(OWNER, "golden_rf.nouniq"),
        "can run after a failure: result": await settle(OWNER, "golden_rf.nouniq"),
    }

    // ---- 6. Cap on concurrent runs (size of the dedicated REFRESH pool) ----
    appConfig.transaction = { ...appConfig.transaction, refresh: { max_concurrent: 1 } }
    const slowStart = await post(OWNER, "golden_rf.slow")
    const busy = await post(OWNER, "golden_rf.nouniq")
    const slowEnd = await settle(OWNER, "golden_rf.slow")
    const freed = await post(OWNER, "golden_rf.nouniq")
    const freedEnd = await settle(OWNER, "golden_rf.nouniq")
    appConfig.transaction = { ...appConfig.transaction, refresh: { max_concurrent: 0 } }
    const disabled = await post(OWNER, "golden_rf.uniq")
    delete appConfig.transaction.refresh
    result["06 concurrency limit"] = {
        "limit 1: slow -> 202": slowStart,
        "limit 1: another MVIEW while slow runs -> 429": busy,
        "limit 1: slow finished": slowEnd,
        "limit 1: can run once finished": freed,
        "limit 1: its result": freedEnd,
        "limit 0 -> 429": disabled,
        "no advisory lock remains": await advisoryLocks(),
    }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
