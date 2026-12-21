// Golden test for re-import and Sync tables.
//
// - Plan validation (if_exists, key_columns) and validation of the schedule body
// - Re-import into an existing table (manager/ingest/write.ts):
//   plain swap (new table, then rename; uid carry-over, privileges and comments re-applied, index names),
//   tables with dependent VIEWs (truncate when the columns match; columns only the table has are kept and truncated),
//   plain append (insert), tables kazamap did not import (not_imported), table_mode mismatch,
//   append tables (versions: match by key and add versions; vanished rows get a kz_deleted_at version; append never deletes;
//   empty and overlapping keys)
// - External table intake (conflict_key validation, key candidates, CheckImportTarget verdicts)
// - Writes to external tables: keyless append, update by key, delete, triggers, RLS, sequences, geometry conversion, partitioned,
//   GENERATED ALWAYS, lock wait, definition left untouched, tables_info stays external
// - Scheduled imports into external tables (update by key, keyless append, schedule table_uid)
// - Direct edit of an append table's _live (manager/table_edit.ts): INSERT a version into the base, REFRESH _live, conflicts; key is kz_uid
// - Schedules (manager/ingest/schedule.ts): register, list, run now, history, stop after consecutive failures, notify, resume, recover, delete,
//   BullMQ job scheduler, owner removed
// - Schedule scenario references: body is scenario + source + target; editing the scenario changes the next run;
//   an admin editing another user's schedule is checked with the owner's role; deleting the scenario stops the schedule; resume with another scenario
// - Notifications (manager/notify.ts): mail, Slack, Slack bot, JSON webhook (the sender is replaced); no credentials leak
// - Whole schedules: registration checks and the run job (fetch URL once, preread, sort, apply, import per table);
//   a series missing from the target becomes a new table (name_2 if taken); unmatched groups are recorded; a run matching nothing fails;
//   notify; reachable from the info tab; runs without a job or re-picked runs fail
//
//   cd api && npx tsx test/golden/sync.ts
//
// Imports come from a URL (HTTP server in this process; 127.0.0.1 is opened with allow_private_cidrs). Creates and drops schema golden_s.

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, packGoldenPath, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "sync.golden.json"))

process.env.KZ_ENV_GOLDEN_SMTP_PASS = "smtp-secret-pass"
process.env.KZ_ENV_GOLDEN_SLACK_URL = "https://hooks.slack.example/services/T000/B000/secret-slack-path"
process.env.KZ_ENV_GOLDEN_SLACK_TOKEN = "xoxb-golden-secret-token"
process.env.KZ_ENV_GOLDEN_HOOK_TOKEN = "Bearer golden-hook-secret"

setupConfig({
    import: {
        max_upload_bytes: 4 * 1024 * 1024,
        concurrency: 1,
        default_schema: "golden_s",
        url: { allow_private_cidrs: ["127.0.0.0/8", "::1/128"] },
        sync: { max_failures: 2 },
    },
    // Mail is sent through mail; notify.email holds only the recipients.
    mail: { host: "smtp.example.jp", port: 587, user: "kazamap", pass: "${KZ_ENV_GOLDEN_SMTP_PASS}", from: "kazamap <noreply@example.jp>" },
    notify: {
        email: { to: ["admin@example.jp"] },
        webhooks: [
            { type: "slack", url: "${KZ_ENV_GOLDEN_SLACK_URL}" },
            { type: "slack_bot", token: "${KZ_ENV_GOLDEN_SLACK_TOKEN}", channel: "C0GOLDEN" },
            { type: "json", url: "https://hooks.example.jp/kazamap", headers: { Authorization: "${KZ_ENV_GOLDEN_HOOK_TOKEN}" } },
        ],
    },
})
const redisUrl = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
writeFileSync(path.join(process.env.CONFIG_DIR!, "redis.yaml"), yaml.dump({
    host: redisUrl.hostname, port: Number(redisUrl.port || 6379), db: Number(redisUrl.pathname.slice(1) || 0),
}))
process.env.INGEST_TEMP_DIR = mkdtempSync(path.join(tmpdir(), "kazamap-golden-sync-"))

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { ParseImportPlan } = await import("kazamap-shared/types/import")
const { ParseImportScheduleCreate, ParseImportScheduleUpdate, ScheduleSourceTargetOf } = await import("kazamap-shared/types/import_schedule")
const { ScenarioPlanOf } = await import("kazamap-shared/types/user_scenarios")
const { StartIngest } = await import("@src/worker/ingest")
const { GetIngestQueue, CloseIngestQueue, ListScheduleJobs } = await import("@src/manager/ingest/queue")
const { RunSchedule, CheckSchedulePattern, FinishScheduleRunIfDone, SettleScheduleRuns, FailScheduleRun, UpdateScheduleRun } = await import("@src/manager/ingest/schedule")
const { ScheduleRunStatusOf, ImportScheduleTargetsSchema } = await import("kazamap-shared/types/import_schedule")
const { Reload } = await import("kazamap-shared/helpers/config")
const { SetNotifyTransport, NotifyInfo } = await import("@src/manager/notify")
const { SetMailTransport } = await import("@src/manager/mail")
const { MaskSecrets } = await import("kazamap-shared/setup/secrets")
const { CheckImportTarget } = await import("@src/manager/ingest/target")
const { GroupWholeRun, ProcessScheduleRun } = await import("@src/manager/ingest/schedule_run")
const { zipSync, strToU8 } = await import("fflate")

const WRITER = "golden_s_writer"
const READER = "golden_s_reader"
const OWNER = "golden_s_owner"
const ROLES = [WRITER, READER, OWNER]
const OTHER_USER_UID = "GOLD-TEST-USER-0002"
const ADMIN_USER_UID = "GOLD-TEST-ADMN-0001"

const CLEANUP_SQL = `DROP SCHEMA IF EXISTS golden_s CASCADE; DROP SCHEMA IF EXISTS golden_sx CASCADE; DROP SCHEMA IF EXISTS golden_s8 CASCADE;`
const SETUP_SQL = `
CREATE SCHEMA golden_s AUTHORIZATION ${OWNER};
GRANT USAGE, CREATE ON SCHEMA golden_s TO ${WRITER};
GRANT USAGE ON SCHEMA golden_s TO ${READER};
GRANT TEMP ON DATABASE kazamap_golden TO ${WRITER};
GRANT ${WRITER}, ${READER} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
CREATE TABLE golden_s.user_t (code text, name text);
GRANT ALL ON golden_s.user_t TO ${WRITER};
TRUNCATE ${SYSTEM_SCHEMA}.imports;
TRUNCATE ${SYSTEM_SCHEMA}.import_schedules;
TRUNCATE ${SYSTEM_SCHEMA}.import_schedule_runs;
TRUNCATE ${SYSTEM_SCHEMA}.import_scenarios;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid IN ('${TEST_USER_UID}', '${OTHER_USER_UID}', '${ADMIN_USER_UID}');
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES
    ('${TEST_USER_UID}', 'user', '${WRITER}', 'writer@example.jp', 'writer'),
    ('${OTHER_USER_UID}', 'user', '${WRITER}', 'other@example.jp', 'other'),
    ('${ADMIN_USER_UID}', 'admin', NULL, 'admin-user@example.jp', 'admin');
`

type User = { uid: string, role: string, pgRole: string | null }
const WRITER_USER: User = { uid: TEST_USER_UID, role: "user", pgRole: WRITER }
const OTHER_USER: User = { uid: OTHER_USER_UID, role: "user", pgRole: WRITER }
const ADMIN_USER: User = { uid: ADMIN_USER_UID, role: "admin", pgRole: null }

// ------------------------------------------------------------------ Import source (HTTP)

/** Path -> CSV content (swapped during the test; zip is a byte array). Unknown paths return 500. */
const files = new Map<string, string | Uint8Array>()
const server = http.createServer((req, res) => {
    const body = files.get(req.url ?? "")
    if (body === undefined) {
        res.writeHead(500).end("broken")
        return
    }
    res.writeHead(200, { "Content-Type": typeof body === "string" ? "text/csv" : "application/zip" }).end(body)
})
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

// ------------------------------------------------------------------ Notification sinks

const sent: unknown[] = []
const fetchStub = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? "{}"))
    const headers = init?.headers as Record<string, string>
    sent.push({
        channel: url.includes("slack.com/api") ? "slack_bot" : url.includes("hooks.slack") ? "slack" : "json",
        // Only whether a URL/token exists is recorded, never the value.
        authorization: headers?.Authorization ? "<set>" : null,
        body,
    })
    if (url.includes("slack.com/api")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } })
    }
    return new Response("ok", { status: 200 })
}
SetNotifyTransport({ fetch: fetchStub as typeof fetch })
SetMailTransport({ send: async (_mail, message) => { sent.push({ channel: "email", ...message }) } })
/** What was sent (the port and uids of the import source change every run, so they are replaced). */
const takeSent = () => JSON.parse(JSON.stringify(sent.splice(0))
    .split(BASE).join("<base>")
    .split(BASE.replace("http://", "")).join("<base>")
    .replace(/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/g, "<uid>"))

// ------------------------------------------------------------------ Calls

const call = async (service: string, method: string, user: User, routePath: string[] = [], data: unknown = {}, queryString: Record<string, unknown> = {}) => {
    const def = Services[service][method] as [Function, unknown]
    const res = await def[0]({ path: routePath, data, queryString }, { headers: {}, userInfo: { user } })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

const plan = (table: string, file: string, patch: Record<string, unknown> = {}) => ({
    version: 1,
    kind: "table",
    format: "csv",
    source: { type: "url", url: `${BASE}/${file}`, service: "file" },
    target: { schema: "golden_s", table, if_exists: "replace" },
    geometry: { type: "none" },
    ...patch,
})

/**
 * Body of POST /imports/schedules: scenario + source + target. Saves the Plan as the user's scenario and references it.
 * Same shape as registerSchedule in the web UI.
 */
const scheduleBody = async (user: User, p: unknown, extra: Record<string, unknown> = {}) => {
    const r = ParseImportPlan(p)
    if (!r.ok || r.plan.kind !== "table") { throw new Error(`invalid plan: ${JSON.stringify(r)}`) }
    const created = await call("scenarios", "post_user", user, [], { title: `scheduled run of ${r.plan.target.table}`, plan: ScenarioPlanOf(r.plan) })
    if (created.status !== 201) { throw new Error(`scenario not created: ${JSON.stringify(created.body)}`) }
    return { scenario: { uid: created.body.rows[0].uid as string }, ...ScheduleSourceTargetOf(r.plan)!, pattern: "0 3 * * *", timezone: "Asia/Tokyo", ...extra }
}

/** POST /imports (a URL, so no file; only the multipart plan). */
const postImport = async (user: User, p: unknown) => {
    const boundary = "----kazamapgoldensync"
    const body = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="plan"\r\n\r\n${JSON.stringify(p)}\r\n--${boundary}--\r\n`)
    const { Readable } = await import("node:stream")
    const stream = Readable.from([body])
    const def = Services.imports.post_index as [Function, unknown]
    const res = await def[0]({ path: [], data: {}, queryString: {} }, {
        headers: { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(body.length) },
        userInfo: { user },
        pipe: stream.pipe.bind(stream), unpipe: stream.unpipe.bind(stream), resume: stream.resume.bind(stream),
    })
    return { status: res.statusCode ?? 200, body: res.body as any }
}

const getImport = async (uid: string) => (await call("imports", "get_index", ADMIN_USER, [uid])).body.rows[0]

/** Waits until done (the record is finished and the BullMQ job too, so the schedule notification has been sent). */
const settle = async (uid: string) => {
    for (let i = 0; i < 400; i++) {
        const r = await getImport(uid)
        if (["succeeded", "failed", "canceled"].includes(r.status) && ["completed", "failed", "unknown"].includes(await GetIngestQueue().getJobState(uid))) { return r }
        await new Promise(res => setTimeout(res, 50))
    }
    throw new Error(`import did not finish: ${uid}`)
}

// uids are numbered in order of appearance
const names = new Map<string, string>()
const nameOf = (kind: string, uid: string | null | undefined) => {
    if (!uid) { return uid ?? null }
    if (!names.has(uid)) { names.set(uid, `<${kind}:${[...names.values()].filter(v => v.startsWith(`<${kind}:`)).length + 1}>`) }
    return names.get(uid)!
}

const errorOf = (res: { status: number, body: any }) => ({
    status: res.status,
    reason: res.body?.reason ?? null,
    ...(res.body?.message ? { message: res.body.message } : {}),
    ...(res.body?.detail ? { detail: res.body.detail } : {}),
})

/** Runs an import and returns the key points of the result. */
const runImport = async (user: User, p: unknown) => {
    const res = await postImport(user, p)
    if (res.status !== 202) { return errorOf(res) }
    const r = await settle(res.body.rows[0].import_id)
    return {
        status: r.status,
        ...(r.error ? { error: r.error } : {}),
        table_uid: nameOf("table", r.table_uid),
        row_count: r.row_count,
        ...(r.summary?.sync ? { sync: r.summary.sync } : {}),
        ...(r.summary?.live_uid ? { live_uid: nameOf("table", r.summary.live_uid) } : {}),
    }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const q = async (sql: string, values: unknown[] = []) => (await admin.query(sql, values)).rows
const result: Record<string, unknown> = {}

/** Table contents (kz_ columns are shape only). */
const contents = async (table: string, order = "code") => (await q(`SELECT * FROM golden_s.${table} ORDER BY ${order}`)).map(r => _.mapValues(r, (v, k) =>
    String(k).startsWith("kz_") ? (v === null ? null : k.endsWith("_at") ? "<time>" : String(k).endsWith("uid") && String(k) !== "kz_uid" && String(k) !== "kz_created_user_uid" ? "<uid>" : k === "kz_uid" ? nameOf("row", v as string) : k === "kz_created_user_uid" ? v : "<uid>") : v))

const relInfo = async (table: string) => {
    const rows = await q(`
        SELECT c.oid::int8 AS oid, c.relacl::text AS acl, obj_description(c.oid, 'pg_class') AS comment,
               (SELECT array_agg(ic.relname::text ORDER BY ic.relname) FROM pg_index i JOIN pg_class ic ON ic.oid = i.indexrelid WHERE i.indrelid = c.oid) AS indexes,
               (SELECT array_agg(a.attname::text || ':' || COALESCE(col_description(c.oid, a.attnum), '') ORDER BY a.attnum) FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
        FROM pg_class c WHERE c.relnamespace = 'golden_s'::regnamespace AND c.relname = $1`, [table])
    return rows[0] ?? null
}

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    await GetIngestQueue().obliterate({ force: true })
    await StartIngest()

    // ---- 1. Validation ----
    const validate = (p: unknown) => {
        const r = ParseImportPlan(p)
        return r.ok ? { ok: true, target: (r.plan as any).target, key_columns: (r.plan as any).key_columns ?? null } : { ok: false, issues: r.issues }
    }
    result["01 Plan validation"] = {
        "plain append": validate(plan("t", "a.csv", { target: { schema: "golden_s", table: "t", if_exists: "append" } })),
        "append re-import without a key": validate(plan("t", "a.csv", { table_mode: "append" })),
        "append re-import (with a key)": validate(plan("t", "a.csv", { table_mode: "append", key_columns: ["code"] })),
        "a new append table needs no key": validate(plan("t", "a.csv", { table_mode: "append", target: { schema: "golden_s", table: "t" } })),
        "key not in the imported columns / duplicated": validate(plan("t", "a.csv", {
            table_mode: "append", key_columns: ["code", "zzz", "code"],
            columns: [{ source: "code", name: "code" }, { source: "name", name: "name" }],
        })),
        "a key may be a lookups column": validate(plan("t", "a.csv", {
            table_mode: "append", key_columns: ["kind_name"],
            columns: [{ source: "code", name: "code" }],
            lookups: [{ source: "code", name: "kind_name", values: { a: "A" } }],
        })),
        "key on plain": validate(plan("t", "a.csv", { key_columns: ["code"] })),
        "scenario append": validate({ ...plan("t", "a.csv"), source: { type: "scenario" }, scenario: { id: "jp.ksj.n03", version: "2024" }, target: { schema: "golden_s", table: "t", if_exists: "append" } }),
    }
    // The body is scenario + source + target. The api (BuildSchedulePlan) builds and validates the Plan.
    const schedule = (extra: Record<string, unknown> = {}) => {
        const r = ParseImportScheduleCreate({
            scenario: { uid: "GOLD-SCEN-0000-0001" }, source: { type: "url", url: `${BASE}/a.csv` }, target: { schema: "golden_s", table: "t", if_exists: "replace" },
            pattern: "0 3 * * *", timezone: "Asia/Tokyo", ...extra,
        })
        return r.ok ? { ok: true, enabled: r.request.enabled, pattern: r.request.pattern } : { ok: false, issues: r.issues.map(i => _.pick(i, ["path", "reason"])) }
    }
    result["02 schedule body validation"] = {
        "URL, replace": schedule(),
        "auto-fetch of a pack scenario": schedule({ scenario: { id: "jp.ksj.n03" }, source: { type: "scenario", scopes: {} } }),
        "uploads cannot be scheduled": schedule({ source: { type: "upload", filename: "a.csv" } }),
        "if_exists is error": schedule({ target: { schema: "golden_s", table: "t" } }),
        "create the schema": schedule({ target: { schema: "golden_s2", table: "t", create_schema: true, if_exists: "replace" } }),
        "plan is not accepted (scenario + source + target)": schedule({ plan: plan("t", "a.csv") }),
        "a scenario is given by either id or uid": schedule({ scenario: { id: "jp.ksj.n03", uid: "GOLD-SCEN-0000-0001" } }),
        "cron with * minutes (every minute)": schedule({ pattern: "* * * * *" }),
        "minutes as a range": schedule({ pattern: "0-30 * * * *" }),
        "6 fields": schedule({ pattern: "0 0 3 * * *" }),
        "unknown time zone": schedule({ timezone: "Asia/Nowhere" }),
        "nothing to change": (() => { const r = ParseImportScheduleUpdate({}); return r.ok ? "ok" : r.issues.map(i => i.reason) })(),
        "cron-parser check": {
            "hourly": CheckSchedulePattern("0 * * * *", "Asia/Tokyo"),
            "invalid month": CheckSchedulePattern("0 3 * 13 *", "Asia/Tokyo"),
        },
    }

    // ---- 3. Plain swap ----
    files.set("/stations_v1.csv", "code,name\nA,Alpha\nB,Bravo\n")
    files.set("/stations_v2.csv", "code,name,kind\nA,Alpha2,x\nC,Charlie,y\nD,Delta,z\n")
    const created = await runImport(WRITER_USER, plan("stations", "stations_v1.csv"))
    await admin.query(`GRANT SELECT ON golden_s.stations TO ${READER}; GRANT UPDATE (name) ON golden_s.stations TO ${READER};
        COMMENT ON TABLE golden_s.stations IS 'Station'; COMMENT ON COLUMN golden_s.stations.name IS 'Station name';`)
    const before = await relInfo("stations")
    const swapped = await runImport(WRITER_USER, plan("stations", "stations_v2.csv"))
    const after = await relInfo("stations")
    result["03 plain replace (swap)"] = {
        "1st run (new)": created,
        "2nd run (a column was added)": swapped,
        "same uid": created.table_uid === swapped.table_uid,
        "oid changes": before.oid !== after.oid,
        "privileges (READER's SELECT and column UPDATE)": { before: before.acl?.includes(READER), after: after.acl?.includes(READER), columnUpdate: (await q(`SELECT has_column_privilege('${READER}', 'golden_s.stations', 'name', 'UPDATE') AS ok`))[0].ok },
        "comments": { table: after.comment, columns: after.columns },
        "index names": after.indexes,
        "contents": await contents("stations"),
        "leftover kz_swap_": (await q(`SELECT count(*)::int AS n FROM pg_class WHERE relname LIKE 'kz_swap_%'`))[0].n,
        "tables_info version (latest)": (await q(`SELECT table_name, (columns::jsonb -> -1 ->> 'name') AS last_column, type FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = 'stations'`)),
    }

    // ---- 4. With dependent VIEWs ----
    await admin.query(`CREATE VIEW golden_s.stations_v AS SELECT code, name FROM golden_s.stations`)
    files.set("/stations_v3.csv", "code,name,kind\nA,Alpha3,x\nE,Echo,w\n")
    const truncated = await runImport(WRITER_USER, plan("stations", "stations_v3.csv"))
    const afterTruncate = await relInfo("stations")
    const differ = await runImport(WRITER_USER, plan("stations", "stations_v1.csv"))
    result["04 with a dependent VIEW"] = {
        "same columns (truncate)": truncated,
        "oid does not change": afterTruncate.oid === after.oid,
        "readable through the VIEW": await q(`SELECT * FROM golden_s.stations_v ORDER BY code`),
        // Columns only the table has (kind) are kept and filled with NULL.
        "columns only in the table are kept (truncate; kind is NULL)": differ,
        "contents (kind is NULL)": await contents("stations"),
        "readable through the VIEW (after the replace)": await q(`SELECT * FROM golden_s.stations_v ORDER BY code`),
        // If a kept column is NOT NULL with no default, PG fails the import (contents stay as before).
        "a kept column is NOT NULL -> fails": await (async () => {
            await admin.query(`UPDATE golden_s.stations SET kind = 'z'; ALTER TABLE golden_s.stations ALTER COLUMN kind SET NOT NULL`)
            const r = await runImport(WRITER_USER, plan("stations", "stations_v1.csv"))
            const kept = await contents("stations")
            await admin.query(`ALTER TABLE golden_s.stations ALTER COLUMN kind DROP NOT NULL`)
            // The message contains the COPY row (the generated kz_uid), so only the reason and column are compared.
            return { import: { status: (r as any).status, reason: (r as any).error?.reason, column: /column "(\w+)"/.exec((r as any).error?.message ?? "")?.[1] ?? null }, contents: kept }
        })(),
    }
    await admin.query(`DROP VIEW golden_s.stations_v`)

    // ---- 4b. Things lost by rebuilding (RLS, user indexes) -> truncate ----
    await admin.query(`ALTER TABLE golden_s.stations ENABLE ROW LEVEL SECURITY;
        CREATE POLICY stations_reader ON golden_s.stations FOR SELECT TO ${READER} USING (code <> 'E');
        CREATE INDEX stations_name_idx ON golden_s.stations (name)`)
    const beforeRls = await relInfo("stations")
    const keptRls = await runImport(WRITER_USER, plan("stations", "stations_v3.csv"))
    const afterRls = await relInfo("stations")
    result["04b things lost by recreating the table"] = {
        "same columns (truncate)": keptRls,
        "oid does not change": beforeRls.oid === afterRls.oid,
        "RLS, policies and indexes are kept": (await q(`SELECT c.relrowsecurity AS rls, (SELECT count(*)::int FROM pg_policy p WHERE p.polrelid = c.oid) AS policies,
            EXISTS (SELECT 1 FROM pg_class i WHERE i.relname = 'stations_name_idx') AS idx FROM pg_class c WHERE c.oid = 'golden_s.stations'::regclass`))[0],
        "columns only in the table are kept (truncate)": await runImport(WRITER_USER, plan("stations", "stations_v1.csv")),
    }
    await admin.query(`DROP POLICY stations_reader ON golden_s.stations; ALTER TABLE golden_s.stations DISABLE ROW LEVEL SECURITY; DROP INDEX golden_s.stations_name_idx`)

    // ---- 5. Plain append, tables not imported, table_mode mismatch ----
    files.set("/more.csv", "code,name,kind\nF,Foxtrot,v\n")
    result["05 plain append and others"] = {
        "append (insert)": await runImport(WRITER_USER, plan("stations", "more.csv", { target: { schema: "golden_s", table: "stations", if_exists: "append" } })),
        "contents after the append": await contents("stations"),
        // Append matches columns by name: columns only the table has (kind) become NULL; columns only the import has are not_replaceable.
        "append with fewer columns (matched by name)": await runImport(WRITER_USER, plan("stations", "stations_v1.csv", { target: { schema: "golden_s", table: "stations", if_exists: "append" } })),
        "contents after the append with fewer columns": await contents("stations"),
        "append with more columns (not_replaceable)": await (async () => {
            files.set("/extra.csv", "code,name,kind,extra\nG,Golf,u,1\n")
            return runImport(WRITER_USER, plan("stations", "extra.csv", { target: { schema: "golden_s", table: "stations", if_exists: "append" } }))
        })(),
        "overwriting a user's table (rejected at intake)": await runImport(WRITER_USER, plan("user_t", "stations_v1.csv")),
        "append Plan on plain": await runImport(WRITER_USER, plan("stations", "stations_v1.csv", { table_mode: "append", key_columns: ["code"] })),
    }

    // ---- 6. Append table (versions) ----
    files.set("/shops_v1.csv", "code,name,price\nS1,One,100\nS2,Two,200\nS3,Three,300\n")
    files.set("/shops_v2.csv", "code,name,price\nS1,One,100\nS2,Two!,250\nS4,Four,400\n")
    files.set("/shops_v3.csv", "code,name,price\nS5,Five,500\nS1,One,101\n")
    files.set("/shops_dup.csv", "code,name,price\nS1,One,100\nS1,Uno,100\n")
    files.set("/shops_null.csv", "code,name,price\nS1,One,100\n,Blank,0\n")
    const appendPlan = (file: string, ifExists = "replace") => plan("shops", file, { table_mode: "append", key_columns: ["code"], target: { schema: "golden_s", table: "shops", if_exists: ifExists } })
    const v1 = await runImport(WRITER_USER, appendPlan("shops_v1.csv"))
    const s1Uid = (await q(`SELECT kz_uid FROM golden_s.shops_live WHERE code = 'S1'`))[0].kz_uid
    const v2 = await runImport(WRITER_USER, appendPlan("shops_v2.csv"))
    const liveV2 = await contents("shops_live")
    const v3 = await runImport(WRITER_USER, appendPlan("shops_v3.csv", "append"))
    result["06 append table (versions)"] = {
        "1st run (new)": v1,
        "2nd run (replace: S2 changed, S3 removed, S4 added)": v2,
        "_live (after the 2nd run)": liveV2,
        "3rd run (append: S1 changed, S5 added; removed rows stay as they are)": v3,
        "_live (after the 3rd run)": await contents("shops_live"),
        "base versions (per entity)": (await q(`SELECT kz_uid, count(*)::int AS versions, count(kz_deleted_at)::int AS deleted FROM golden_s.shops GROUP BY kz_uid ORDER BY min(code)`))
            .map(r => ({ ...r, kz_uid: nameOf("row", r.kz_uid) })),
        "S1's entity keeps the same uid": (await q(`SELECT kz_uid FROM golden_s.shops_live WHERE code = 'S1'`))[0].kz_uid === s1Uid,
        "duplicate keys": await runImport(WRITER_USER, appendPlan("shops_dup.csv")),
        "empty key": await runImport(WRITER_USER, appendPlan("shops_null.csv")),
        "key column does not exist": await runImport(WRITER_USER, plan("shops", "shops_v1.csv", { table_mode: "append", key_columns: ["zzz"], target: { schema: "golden_s", table: "shops", if_exists: "replace" } })),
        "a failure adds no version": (await q(`SELECT count(*)::int AS n FROM golden_s.shops`))[0].n,
        // Append matches columns by name: a file without price. Matched S1 inherits the current version's price, new S6 gets NULL.
        // Swap still compares the column order as is (not_replaceable).
        // (Later scenes use the contents of shops, so this uses a separate table shops_names.)
        "append with fewer columns (matched by name)": await (async () => {
            files.set("/shops_noprice.csv", "code,name\nS1,Uno\nS6,Six\n")
            const namesPlan = (file: string, ifExists: string) => plan("shops_names", file, { table_mode: "append", key_columns: ["code"], target: { schema: "golden_s", table: "shops_names", if_exists: ifExists } })
            await runImport(WRITER_USER, namesPlan("shops_v1.csv", "replace"))
            return {
                "append": await runImport(WRITER_USER, namesPlan("shops_noprice.csv", "append")),
                "_live": await contents("shops_names_live"),
                "replace (not_replaceable)": await runImport(WRITER_USER, namesPlan("shops_noprice.csv", "replace")),
            }
        })(),
    }

    // ---- 6b. Entities with the same key overlap in the current table (e.g. by direct edit): the count is reported ----
    files.set("/dups_v1.csv", "code,name\nD1,One\nD2,Two\n")
    const dupsPlan = (ifExists: string) => plan("dups", "dups_v1.csv", { table_mode: "append", key_columns: ["code"], target: { schema: "golden_s", table: "dups", if_exists: ifExists } })
    await runImport(WRITER_USER, dupsPlan("replace"))
    // Matching picks the entity with the smaller kz_uid (applyVersions in write.ts). The overlapping uid must always be smaller than the uid of the original entity,
    // which the import generates randomly (1 is the smallest uid character). Starting with GOLD- made the order vs. the original change every run and the result flaky.
    const addDuplicate = (n: number) => admin.query(`INSERT INTO golden_s.dups (kz_id, kz_uid, code, name) VALUES ('GOLD-DUPE-VERS-000${n}', '1111-1111-1111-111${n}', 'D1', 'Dup');
        REFRESH MATERIALIZED VIEW golden_s.dups_live`)
    await addDuplicate(1)
    const dupReplace = await runImport(WRITER_USER, dupsPlan("replace"))
    await addDuplicate(2)
    const dupAppend = await runImport(WRITER_USER, dupsPlan("append"))
    result["06b duplicate keys in the current table"] = {
        "replace (one of the duplicates is treated as removed)": dupReplace,
        "append (duplicates are kept)": dupAppend,
        "_live": await contents("dups_live"),
    }

    // ---- 6c. Re-importing an exported file (the file's kz_uid is used as the row's kz_uid) ----
    const U = (n: string) => `GOLD-EXPT-ROWS-000${n}`
    const xy = { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom" }
    const expPlan = (file: string, ifExists: string, patch: Record<string, unknown> = {}) =>
        plan("exp", file, { geometry: xy, target: { schema: "golden_s", table: "exp", if_exists: ifExists }, ...patch })
    // kz_id and kz_created_at (columns added when an append table is exported) are not imported.
    files.set("/exp_v1.csv", `kz_uid,kz_id,kz_created_at,code,name,lon,lat\n${U("A")},GOLD-EXPT-VERS-000A,2020-01-01,A,Alpha,139,35\n${U("B")},GOLD-EXPT-VERS-000B,2020-01-01,B,Bravo,140,36\n`)
    // A is unchanged, B changes name and position, C has a new kz_uid.
    files.set("/exp_v2.csv", `kz_uid,code,name,lon,lat\n${U("A")},A,Alpha,139,35\n${U("B")},B,Bravo!,141,36\n${U("C")},C,Charlie,142,37\n`)
    files.set("/exp_v3.csv", `KZ_UID,code,name,lon,lat\n${U("A")},A,Alpha3,139,35\n${U("D")},D,Delta,143,38\n`)
    files.set("/exp_bad.csv", `kz_uid,code,name,lon,lat\nnot-a-uid,X,Bad,1,1\n,Y,Empty,1,1\n`)
    files.set("/exp_dup.csv", `kz_uid,code,name,lon,lat\n${U("A")},A,Alpha,139,35\n${U("A")},Z,Again,139,35\n`)
    files.set("/exp_nouid.csv", "code,name,lon,lat\nN,November,144,39\n")
    // Rows with the same code: the row with the file's kz_uid first (assigned kz_uids differ per run, so ordering by kz_uid alone is unstable).
    const expRows = async (table = "exp") => (await q(`SELECT kz_uid, code, name, lon, lat, geom IS NOT NULL AS has_geom FROM golden_s.${table} ORDER BY code, kz_uid NOT LIKE 'GOLD-%', kz_uid`))
        .map(r => ({ ...r, kz_uid: String(r.kz_uid).startsWith("GOLD-") ? r.kz_uid : "<generated>" }))
    const expNew = await runImport(WRITER_USER, expPlan("exp_v1.csv", "error"))
    const expColumns = (await q(`SELECT string_agg(attname, ',' ORDER BY attnum) AS c FROM pg_attribute WHERE attrelid = 'golden_s.exp'::regclass AND attnum > 0 AND NOT attisdropped`))[0].c
    const expRowsNew = await expRows()
    const expUpsert = await runImport(WRITER_USER, expPlan("exp_v2.csv", "append"))
    const expRowsUpsert = await expRows()
    const expAgain = await runImport(WRITER_USER, expPlan("exp_v2.csv", "append"))
    const expBad = await runImport(WRITER_USER, expPlan("exp_bad.csv", "append"))
    const expDup = await runImport(WRITER_USER, expPlan("exp_dup.csv", "append"))
    // Appending a file without kz_uid just adds rows as before (new kz_uid).
    const expNoUid = await runImport(WRITER_USER, expPlan("exp_nouid.csv", "append"))
    // Dropping kz_uid (include: false) in a Plan with columns is a normal append (new kz_uid; the same rows are duplicated).
    const expColumnsPlan = (uid: boolean) => ["kz_uid", "code", "name", "lon", "lat"].map(c => ({ source: c, name: c === "kz_uid" ? "src_kz_uid" : c, include: c !== "kz_uid" || uid }))
    const expOff = await runImport(WRITER_USER, expPlan("exp_v2.csv", "append", { columns: expColumnsPlan(false) }))
    const expRowsOff = await expRows()
    // Replace (written in place): keeps the file's kz_uid (even with uppercase column names); rows missing from the file are deleted.
    const expSwap = await runImport(WRITER_USER, expPlan("exp_v3.csv", "replace"))
    const expRowsSwap = await expRows()

    // Append table: match by kz_uid without key_columns.
    const exhPlan = (file: string, ifExists: string, patch: Record<string, unknown> = {}) =>
        plan("exh", file, { geometry: xy, table_mode: "append", target: { schema: "golden_s", table: "exh", if_exists: ifExists }, ...patch })
    const exhRows = async () => (await q(`SELECT kz_uid, code, name, geom IS NOT NULL AS has_geom FROM golden_s.exh_live ORDER BY code`))
    const exhVersions = async () => (await q(`SELECT kz_uid, count(*)::int AS versions, count(kz_deleted_at)::int AS deleted, count(*) FILTER (WHERE kz_id LIKE 'GOLD-%')::int AS ids_from_file
        FROM golden_s.exh GROUP BY kz_uid ORDER BY kz_uid`))
    const exhNew = await runImport(WRITER_USER, exhPlan("exp_v1.csv", "error"))
    const exhReplace = await runImport(WRITER_USER, exhPlan("exp_v2.csv", "replace"))
    const exhLiveReplace = await exhRows()
    // v3 has only A (changed) and D (new): replace, so B and C are removed.
    const exhReplace2 = await runImport(WRITER_USER, exhPlan("exp_v3.csv", "replace"))
    const exhLiveReplace2 = await exhRows()
    // When the removed B and C come back with the same kz_uid, the entity returns (append: D stays as is).
    // Shaped as if the clock went back (the deletion version's time is moved 1 hour ahead): the restored version is later than the deletion version and shows up in _live.
    await admin.query(`UPDATE golden_s.exh SET kz_created_at = kz_created_at + interval '1 hour' WHERE kz_deleted_at IS NOT NULL`)
    const exhRevive = await runImport(WRITER_USER, exhPlan("exp_v2.csv", "append"))
    result["06c re-importing an exported file (kz_uid)"] = {
        "validation: no key needed if columns has kz_uid": validate(plan("t", "a.csv", { table_mode: "append", columns: [{ source: "kz_uid", name: "src_kz_uid" }, { source: "code", name: "code" }] })),
        "validation: a key is needed if columns has no kz_uid (excluded)": validate(plan("t", "a.csv", { table_mode: "append", columns: [{ source: "kz_uid", name: "src_kz_uid", include: false }, { source: "code", name: "code" }] })),
        "plain: new table": expNew,
        "plain: columns (kz_id and kz_created_at are not imported)": expColumns,
        "plain: rows (kz_uid comes from the file)": expRowsNew,
        "plain: append (upsert: B changed, C added)": expUpsert,
        "plain: rows after the append": expRowsUpsert,
        "plain: the same file again (all identical)": expAgain,
        "plain: malformed or empty kz_uid": expBad,
        "plain: kz_uid duplicated in the file": expDup,
        "plain: append of a file without kz_uid (insert)": expNoUid,
        "plain: append with a Plan that excludes kz_uid (insert)": expOff,
        "plain: rows after the append with kz_uid excluded": expRowsOff,
        "plain: replace (written in place)": expSwap,
        "plain: rows after the replace": expRowsSwap,
        "append: new table": exhNew,
        "append: replace (no key; B changed, C added)": exhReplace,
        "append: _live": exhLiveReplace,
        "append: replace (A changed, D added, B and C removed)": exhReplace2,
        "append: _live (2nd run)": exhLiveReplace2,
        "append: append (removed B and C come back with the same kz_uid)": exhRevive,
        "append: _live (3rd run)": await exhRows(),
        "append: base versions (kz_id from the file is not used)": await exhVersions(),
        "append: file with neither kz_uid nor key": await runImport(WRITER_USER, exhPlan("exp_nouid.csv", "replace")),
    }

    // ---- 6d. Re-importing by kz_uid tolerates column changes (columns match by name; columns missing from the file are not overwritten; columns missing from the table are not_replaceable) ----
    // No name column and a different order: A gets a new code (name unchanged), E is new (name NULL).
    files.set("/exp_less.csv", `kz_uid,lat,lon,code\n${U("A")},35,139,A2\n${U("E")},40,145,E\n`)
    // A column the table lacks (memo) is present.
    files.set("/exp_more.csv", `kz_uid,code,name,lon,lat,memo\n${U("A")},A2,Alpha4,139,35,x\n`)
    const oidOf = async (table: string) => (await q(`SELECT 'golden_s.${table}'::regclass::oid::text AS oid`))[0].oid
    const expOid = await oidOf("exp")
    const lessAppend = await runImport(WRITER_USER, expPlan("exp_less.csv", "append"))
    const lessAppendRows = await expRows()
    const moreAppend = await runImport(WRITER_USER, expPlan("exp_more.csv", "append"))
    // Excluding it from the imported columns (include: false) makes the import work.
    const moreColumns = ["kz_uid", "code", "name", "lon", "lat", "memo"].map(c => ({ source: c, name: c === "kz_uid" ? "src_kz_uid" : c, include: c !== "memo" }))
    const moreOff = await runImport(WRITER_USER, expPlan("exp_more.csv", "append", { columns: moreColumns }))
    // Replace: the table is not rebuilt (same oid). Rows whose kz_uid is not in the file (D) are deleted. name is unchanged.
    const lessReplace = await runImport(WRITER_USER, expPlan("exp_less.csv", "replace"))
    const lessReplaceRows = await expRows()
    const sameOid = await oidOf("exp") === expOid
    // A NOT NULL column is missing from the file and there are new rows: fails with a PG NOT NULL violation (nothing is written).
    await admin.query(`UPDATE golden_s.exp SET name = 'x' WHERE name IS NULL; ALTER TABLE golden_s.exp ALTER COLUMN name SET NOT NULL`)
    files.set("/exp_less2.csv", `kz_uid,lat,lon,code\n${U("A")},35,139,A3\n${U("F")},41,146,F\n`)
    const notNull = await runImport(WRITER_USER, expPlan("exp_less2.csv", "append")).then((r: any) => ({ status: r.status, reason: r.error?.reason }))
    const notNullRows = await expRows()
    // If only existing rows are involved, writing works without the NOT NULL column.
    files.set("/exp_less3.csv", `kz_uid,lat,lon,code\n${U("A")},35,139,A3\n`)
    const notNullUpdate = await runImport(WRITER_USER, expPlan("exp_less3.csv", "append"))
    // Append table: a file without name. A gets a new code (name copied into the new version), B is unchanged (name is not compared), G is new (name NULL).
    // Replace, so C and D get deletion versions (name copied).
    files.set("/exh_less.csv", `kz_uid,lat,lon,code\n${U("A")},35,139,A9\n${U("B")},36,141,B\n${U("G")},42,147,G\n`)
    const exhLess = await runImport(WRITER_USER, exhPlan("exh_less.csv", "replace"))
    const exhLessLive = await exhRows()
    const exhLessDeleted = await q(`SELECT DISTINCT ON (kz_uid) kz_uid, code, name FROM golden_s.exh WHERE kz_deleted_at IS NOT NULL ORDER BY kz_uid, kz_created_at DESC`)
    // A vanished C comes back in a file without name: name is copied from the last version (the deletion version, which holds the previous value).
    files.set("/exh_revive_less.csv", `kz_uid,lat,lon,code\n${U("C")},37,142,C\n`)
    const exhReviveLess = await runImport(WRITER_USER, exhPlan("exh_revive_less.csv", "append"))
    const exhReviveLessLive = await exhRows()
    const exhMore = await runImport(WRITER_USER, exhPlan("exp_more.csv", "append"))
    result["06d files with added or missing columns when re-importing kz_uid"] = {
        "plain: append of a file with fewer columns in a different order": lessAppend,
        "plain: rows after the append (A's name is kept, E's name is NULL)": lessAppendRows,
        "plain: file with a column the table lacks (not_replaceable)": moreAppend,
        "plain: exclude that column from the imported columns": moreOff,
        "plain: replace with a file with fewer columns (written in place; D is removed)": lessReplace,
        "plain: rows after the replace": lessReplaceRows,
        "plain: the table is not recreated by the replace (same oid)": sameOid,
        "plain: NOT NULL column missing and there are new rows": notNull,
        "plain: rows after the failure (unchanged)": notNullRows,
        "plain: without the NOT NULL column, existing rows can still be written": notNullUpdate,
        "append: replace with a file with fewer columns": exhLess,
        "append: _live (A's name from the previous version, G's name is NULL)": exhLessLive,
        "append: deletion version (name is copied)": exhLessDeleted,
        "append: removed C comes back with a file without name": exhReviveLess,
        "append: _live (the returned C's name is from the deletion version)": exhReviveLessLive,
        "append: file with a column the table lacks (not_replaceable)": exhMore,
    }

    // ---- 6e. Fitting the table's columns to the file (target.fit_columns: for a table kazamap imported, the owner's privileges may rewrite the definition) ----
    const fitTarget = (ifExists: string) => ({ schema: "golden_s", table: "exp", if_exists: ifExists, fit_columns: true })
    const expDef = async () => (await q(`SELECT string_agg(attname || ' ' || format_type(atttypid, atttypmod), ', ' ORDER BY attnum) AS c FROM pg_attribute WHERE attrelid = 'golden_s.exp'::regclass AND attnum > 0 AND NOT attisdropped`))[0].c
    const fitOid = await oidOf("exp")
    // Append: adds memo, which the table lacks (same oid). E's memo is NULL.
    const fitAppend = await runImport(WRITER_USER, expPlan("exp_more.csv", "append", { target: fitTarget("append") }))
    const fitAppendDef = await expDef()
    const fitAppendRows = await q(`SELECT kz_uid, code, name, memo FROM golden_s.exp ORDER BY kz_uid`)
    const fitAppendSameOid = await oidOf("exp") === fitOid
    // Replace: rebuilds in the file's shape (name and memo go away, note is added; oid changes).
    files.set("/exp_shape.csv", `kz_uid,code,lon,lat,note\n${U("A")},A5,139,35,n1\n${U("H")},H,148,43,n2\n`)
    const fitReplace = await runImport(WRITER_USER, expPlan("exp_shape.csv", "replace", { target: fitTarget("replace") }))
    const fitReplaceDef = await expDef()
    const fitReplaceRows = await q(`SELECT kz_uid, code, note, geom IS NOT NULL AS has_geom FROM golden_s.exp ORDER BY kz_uid`)
    const fitReplaceSameOid = await oidOf("exp") === fitOid
    // Appending (insert) a file without kz_uid: not_replaceable without fit_columns; with it, columns the table lacks are added.
    files.set("/exp_nouid_more.csv", "code,lon,lat,extra\nI,149,44,e1\n")
    const noUidMore = await runImport(WRITER_USER, expPlan("exp_nouid_more.csv", "append"))
    const fitNoUid = await runImport(WRITER_USER, expPlan("exp_nouid_more.csv", "append", { target: fitTarget("append") }))
    const fitNoUidDef = await expDef()
    const fitNoUidRows = await q(`SELECT code, note, extra, kz_uid LIKE 'GOLD-%' AS uid_from_file FROM golden_s.exp ORDER BY code`)
    result["06e fitting the table's columns to the file (fit_columns)"] = {
        "validation: cannot be used for a new table (if_exists: error)": validate(expPlan("exp_more.csv", "error", { target: fitTarget("error") })),
        "validation: cannot be used for a table that keeps history": validate(exhPlan("exp_more.csv", "append", { target: { schema: "golden_s", table: "exh", if_exists: "append", fit_columns: true } })),
        "append: add a column the table lacks": fitAppend,
        "columns after the append": fitAppendDef,
        "rows after the append": fitAppendRows,
        "append does not recreate the table (same oid)": fitAppendSameOid,
        "replace: recreate in the file's shape (swap)": fitReplace,
        "columns after the replace": fitReplaceDef,
        "rows after the replace": fitReplaceRows,
        "replace recreates the table (same oid)": fitReplaceSameOid,
        "append without kz_uid: no fit_columns (not_replaceable)": noUidMore,
        "append without kz_uid: add a column the table lacks (insert)": fitNoUid,
        "columns after the append without kz_uid": fitNoUidDef,
        "rows after the append without kz_uid": fitNoUidRows,
    }

    // ---- 7. Direct edit of an append table's _live ----
    const liveUid = (await q(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = 'shops_live'`))[0].uid
    const unwrap = (body: any) => body?.rows?.[0] ?? body
    const detail = unwrap((await call("tables", "get_index", WRITER_USER, [liveUid])).body)
    const rows = unwrap((await call("tables", "get_index", WRITER_USER, [liveUid, "rows"], {}, { sort: "code" })).body)
    const keyOf = (code: string) => rows.keys[rows.data.findIndex((r: unknown[]) => r[rows.columns.indexOf("code")] === code)]
    const save = (body: unknown) => call("tables", "post_index", WRITER_USER, [liveUid, "rows"], body)
    const edited = await save({
        updates: [{ key: keyOf("S1"), set: { name: "One!" }, old: { name: "One" } }],
        deletes: [{ key: keyOf("S4") }],
        inserts: [{ values: { code: "S9", name: "Nine", price: "900" } }],
    })
    const conflict = await save({ updates: [{ key: keyOf("S1"), set: { name: "x" }, old: { name: "One" } }] })
    result["07 direct edit of an append table's _live"] = {
        "append_edit": detail.append_edit && { ...detail.append_edit, base_uid: nameOf("table", detail.append_edit.base_uid) },
        "key": { key_kind: rows.key_kind, key: JSON.parse(rows.keys[0]).length },
        "save": { status: edited.status, ...(_.pick(unwrap(edited.body), ["inserted", "updated", "deleted", "reason", "message"])), inserted_keys: (unwrap(edited.body).inserted_keys ?? []).length },
        "_live (refreshed)": await contents("shops_live"),
        "number of base versions": (await q(`SELECT count(*)::int AS n FROM golden_s.shops`))[0].n,
        "an update with a stale value conflicts": { status: conflict.status, reason: conflict.body?.reason, conflicts: conflict.body?.detail?.conflicts?.map((c: any) => ({ op: c.op, current: c.current ? "<row>" : null })) },
        "kz_ columns cannot be written": await save({ updates: [{ key: keyOf("S1"), set: { kz_created_at: "2020-01-01" }, old: { kz_created_at: null } }] }).then(errorOf),
        "a plain MVIEW cannot be written": await (async () => {
            await admin.query(`CREATE MATERIALIZED VIEW golden_s.plain_mv AS SELECT code FROM golden_s.stations; GRANT SELECT ON golden_s.plain_mv TO ${WRITER}`)
            await call("tables", "post_scan", WRITER_USER)
            const uid = (await q(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_name = 'plain_mv'`))[0].uid
            const d = unwrap((await call("tables", "get_index", WRITER_USER, [uid])).body)
            const r = await call("tables", "post_index", WRITER_USER, [uid, "rows"], { deletes: [{ key: "[\"(0,1)\"]" }] })
            return { append_edit: d.append_edit, save: errorOf(r) }
        })(),
    }

    // ---- 8. Schedules ----
    files.set("/city.csv", "code,name\n1,Sapporo\n2,Sendai\n")
    const createRes = await call("imports", "post_schedules", WRITER_USER, [], await scheduleBody(WRITER_USER, plan("cities", "city.csv")))
    const scheduleUid = createRes.body.rows?.[0]?.uid ?? createRes.body.uid
    const shapeSchedule = (s: any) => s && {
        ..._.omit(s, ["created_at", "updated_at"]),
        uid: nameOf("schedule", s.uid),
        scenario: s.scenario?.uid ? { uid: nameOf("scenario", s.scenario.uid) } : s.scenario,
        source: s.source && { ...s.source, url: s.source.url?.replace(BASE, "<base>") },
        table_uid: nameOf("table", s.table_uid),
        source_name: s.source_name?.replace(BASE, "<base>"),
        next_run_at: s.next_run_at ? "<time>" : null,
        last_run: s.last_run && {
            ...s.last_run, run_id: "<run>", import_id: "<import>", started_at: !!s.last_run.started_at, finished_at: !!s.last_run.finished_at,
            error: s.last_run.error && { ...s.last_run.error, message: s.last_run.error.message?.split(BASE.replace("http://", "")).join("<base>") },
        },
    }
    const getSchedule = async (user = WRITER_USER) => {
        const r = await call("imports", "get_schedules", user, [scheduleUid])
        return r.status === 200 ? shapeSchedule(r.body.rows?.[0] ?? r.body) : { status: r.status }
    }
    const runNow = async () => {
        const r = await call("imports", "post_schedules", WRITER_USER, [scheduleUid, "run"])
        if (r.status !== 202) { return errorOf(r) }
        const done = await settle(r.body.rows[0].import_id)
        // Run: the response's run_id is the same run as the import's schedule_run_uid.
        return {
            status: done.status, error: done.error?.reason ?? null, schedule_uid: nameOf("schedule", done.schedule_uid), sync: done.summary?.sync ?? null,
            run: nameOf("run", r.body.rows[0].run_id), same_run: done.schedule_run_uid === r.body.rows[0].run_id,
        }
    }
    const jobs = async () => (await ListScheduleJobs()).map(j => ({ schedule: nameOf("schedule", j.scheduleUid), next: j.next !== null }))
    const s8: Record<string, unknown> = {
        "registration": { status: createRes.status, schedule: shapeSchedule(createRes.body.rows?.[0] ?? createRes.body) },
        "BullMQ job scheduler": await jobs(),
        "not visible to other users": await getSchedule(OTHER_USER),
        "visible to admin": !!(await getSchedule(ADMIN_USER) as any).uid,
        "list (own)": (await call("imports", "get_schedules", WRITER_USER)).body.rows.length,
        "list (another user)": (await call("imports", "get_schedules", OTHER_USER)).body.rows.length,
        "list (admin sees all)": (await call("imports", "get_schedules", ADMIN_USER)).body.rows.length,
        // My account: even an admin sees only the schedules they registered.
        "list (admin, ?mine=1)": (await call("imports", "get_schedules", ADMIN_USER, [], {}, { mine: "1" })).body.rows.length,
        "list (own, ?mine=1)": (await call("imports", "get_schedules", WRITER_USER, [], {}, { mine: "1" })).body.rows.length,
        "an unparsable cron is rejected": errorOf(await call("imports", "post_schedules", WRITER_USER, [], await scheduleBody(WRITER_USER, plan("cities", "city.csv"), { pattern: "0 * * 13 *" }))),
        "1st run (run now)": await runNow(),
    }
    takeSent()
    // The import source breaks: it fails twice in a row and stops (max_failures: 2).
    files.delete("/city.csv")
    s8["2nd run (fails)"] = await runNow()
    s8["notification (failed)"] = takeSent()
    s8["3rd run (fails -> stops)"] = await runNow()
    s8["notification (failed, stopped)"] = takeSent()
    s8["stopped schedule"] = await getSchedule()
    s8["removed from BullMQ"] = await jobs()
    s8["run now works even when stopped (still broken)"] = await runNow()
    takeSent()
    // Fix and resume: success sends a recovery notification.
    files.set("/city.csv", "code,name\n1,Sapporo\n2,Sendai\n3,Morioka\n")
    const resumed = await call("imports", "put_schedules", WRITER_USER, [scheduleUid], { enabled: true, pattern: "30 4 * * 1" })
    s8["resume (the time is changed too)"] = shapeSchedule(resumed.body.rows?.[0] ?? resumed.body)
    s8["back in BullMQ"] = await jobs()
    s8["4th run (succeeds)"] = await runNow()
    s8["notification (recovered)"] = takeSent()
    s8["history (per schedule)"] = (await call("imports", "get_index", WRITER_USER, [], {}, { schedule: scheduleUid })).body.rows.map((r: any) => ({ status: r.status, error: r.error?.reason ?? null, schedule_uid: nameOf("schedule", r.schedule_uid) }))
    const citiesUid = (await q(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = 'cities'`))[0].uid
    s8["history (per table)"] = (await call("imports", "get_index", WRITER_USER, [], {}, { table: citiesUid })).body.rows.length
    s8["schedules of the table"] = (await call("imports", "get_schedules", WRITER_USER, [], {}, { table: citiesUid })).body.rows.map(shapeSchedule)
    // Run records: the run list and one run (stage, import set); visible only to those who can see them.
    const shapeRun = (r: any) => ({
        run: nameOf("run", r.run_id), schedule: nameOf("schedule", r.schedule_uid), manual: r.manual, status: r.status, stage: r.stage, error: r.error?.reason ?? null,
        started_at: !!r.started_at, finished_at: !!r.finished_at,
        imports: r.imports.map((i: any) => ({ status: i.status, table: `${i.target_schema}.${i.target_table}`, table_uid: nameOf("table", i.table_uid), error: i.error?.reason ?? null, row_count: i.row_count })),
    })
    const getRuns = (user: User, extra: string[] = [], query: Record<string, unknown> = {}) => call("imports", "get_schedules", user, [scheduleUid, "runs", ...extra], {}, query)
    const runList = (await getRuns(WRITER_USER)).body.rows
    s8["run list"] = runList.map(shapeRun)
    s8["one run (the first)"] = shapeRun((await getRuns(WRITER_USER, [runList.at(-1).run_id])).body.rows[0])
    s8["run list (?limit=2)"] = (await getRuns(WRITER_USER, [], { limit: "2" })).body.rows.map((r: any) => nameOf("run", r.run_id))
    s8["runs (not visible to another user)"] = { list: (await getRuns(OTHER_USER)).status, one: (await getRuns(OTHER_USER, [runList[0].run_id])).status }
    s8["runs (visible to admin)"] = { list: (await getRuns(ADMIN_USER)).body.rows.length, one: (await getRuns(ADMIN_USER, [runList[0].run_id])).status }
    s8["runs (missing run, not a uid)"] = [(await getRuns(WRITER_USER, ["GOLD-NONE-0000-0001"])).status, (await getRuns(WRITER_USER, ["x"])).status]
    // Same entry as the worker's sync job (creates the record and enqueues unless stopped). Skipped while the previous run is unfinished.
    const running = await RunSchedule(scheduleUid)
    const again = await RunSchedule(scheduleUid)
    s8["sync job (twice in a row)"] = { first: running.started, second: again.started ? "started" : again.reason }
    if (running.started && running.import_id) { await settle(running.import_id) }
    // Two at once (the worker's cron overlapping run-now): only one is enqueued (schedule_run lock).
    const together = await Promise.all([RunSchedule(scheduleUid), RunSchedule(scheduleUid, true)])
    s8["sync job (twice at the same time)"] = together.map(r => r.started ? "started" : r.reason).sort()
    for (const r of together) { if (r.started && r.import_id) { await settle(r.import_id) } }
    takeSent()
    // End of a run: places the run and imports directly in the DB to build the state where the end hook was missed.
    const putRun = async (run: string, imports: { uid: string, status: string }[]) => {
        await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.import_schedule_runs (uid, created_user_uid, schedule_uid, manual, status, stage, started_at)
            VALUES ($1, $2, $3, false, 'running', 'importing', clock_timestamp())`, [run, TEST_USER_UID, scheduleUid])
        for (const i of imports) {
            await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.imports (uid, created_user_uid, status, plan, target_schema, target_table, schedule_uid, schedule_run_uid, finished_at)
                VALUES ($1, $2, $3, '{}', 'golden_s', 'cities', $4, $5, clock_timestamp())`, [i.uid, TEST_USER_UID, i.status, scheduleUid, run])
        }
    }
    const runStatus = async (run: string) => (await q(`SELECT status, finished_at IS NOT NULL AS finished FROM ${SYSTEM_SCHEMA}.import_schedule_runs_live WHERE uid = $1`, [run]))[0]
    const failuresNow = async () => (await getSchedule() as any).consecutive_failures
    const s8r: Record<string, unknown> = {
        "how a run's status is decided (ScheduleRunStatusOf)": {
            "only successes": ScheduleRunStatusOf(["succeeded", "succeeded"]),
            "one failure": ScheduleRunStatusOf(["succeeded", "failed", "canceled"]),
            "all canceled": ScheduleRunStatusOf(["canceled", "canceled"]),
            "success and canceled": ScheduleRunStatusOf(["succeeded", "canceled"]),
            "no imports": ScheduleRunStatusOf([]),
        },
    }
    // A run whose imports were all cancelled is cancelled (counted as neither failure nor success; no notification). Even if the end record was missed, the next run finishes it and enqueues.
    const failuresBefore = await failuresNow()
    await putRun("GOLD-RUN0-0000-0001", [{ uid: "GOLD-RUN0-IMP0-0001", status: "canceled" }])
    const next = await RunSchedule(scheduleUid)
    if (next.started && next.import_id) { await settle(next.import_id) }
    s8r["a canceled run is not finished -> next run"] = {
        started: next.started ? "started" : next.reason, previous: await runStatus("GOLD-RUN0-0000-0001"),
        failures: { before: failuresBefore, after: await failuresNow() }, sent: takeSent().length,
    }
    // A run whose imports are still unfinished is not finished (the next run is skipped).
    await putRun("GOLD-RUN0-0000-0002", [{ uid: "GOLD-RUN0-IMP0-0002", status: "succeeded" }, { uid: "GOLD-RUN0-IMP0-0003", status: "running" }])
    s8r["a run with an import in progress"] = { finish: await FinishScheduleRunIfDone("GOLD-RUN0-0000-0002"), run_schedule: await RunSchedule(scheduleUid).then(r => r.started ? "started" : r.reason) }
    // The rest end in failure -> the sweep (SettleScheduleRuns) fails the run and notifies (one mail per run). Finishing the same run concurrently still counts once.
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.imports (uid, created_user_uid, status, plan, target_schema, target_table, schedule_uid, schedule_run_uid, error, finished_at)
        VALUES ('GOLD-RUN0-IMP0-0003', $1, 'failed', '{}', 'golden_s', 'cities', $2, 'GOLD-RUN0-0000-0002', '{"reason":"fetch_failed"}', clock_timestamp())`, [TEST_USER_UID, scheduleUid])
    const both = await Promise.all([FinishScheduleRunIfDone("GOLD-RUN0-0000-0002"), FinishScheduleRunIfDone("GOLD-RUN0-0000-0002")])
    s8r["finishing the same run concurrently"] = {
        finished: both.map(r => r ? r.status : null).sort(),
        versions: (await q(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.import_schedule_runs WHERE uid = 'GOLD-RUN0-0000-0002'`))[0].n,
        settle_after: await SettleScheduleRuns(),
    }
    await putRun("GOLD-RUN0-0000-0003", [{ uid: "GOLD-RUN0-IMP0-0004", status: "failed" }])
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.imports SET error = '{"reason":"fetch_failed"}' WHERE uid = 'GOLD-RUN0-IMP0-0004'`)
    s8r["cleanup finishes it (two failures in a row stop the schedule)"] = {
        settled: (await SettleScheduleRuns()).map(u => nameOf("run", u)), run: await runStatus("GOLD-RUN0-0000-0003"), failures: await failuresNow(),
        disabled_reason: (await getSchedule() as any).disabled_reason,
    }
    s8r["notification (one per run)"] = takeSent()
    // Resume for the following cases.
    await call("imports", "put_schedules", WRITER_USER, [scheduleUid], { enabled: true })
    // Do not read _live inside a write transaction. _live is REFRESHed (ACCESS EXCLUSIVE) at the end of a statement, so reading it inside deadlocks with other concurrent
    // write transactions (end of a run vs. enqueueing the next run, or different schedules enqueueing at once).
    // Hold the table on another connection and look at the first lock the function waits for.
    // (A materialized view cannot be LOCKed, so insert a row into the base table to hold the REFRESH lock, then ROLLBACK to undo it.)
    // (Before REFRESH it waits for an advisory lock that serializes REFRESH, so waits without a relation are reported by locktype.)
    const firstWait = async (hold: string[], fn: () => Promise<unknown>) => {
        const holder = new pg.Client({ connectionString: SUPERUSER_URL })
        await holder.connect()
        try {
            await holder.query("BEGIN")
            for (const sql of hold) { await holder.query(sql, sql.includes("$1") ? [TEST_USER_UID] : []) }
            const running = fn()
            let wait: { relation: string, mode: string } | undefined
            for (let i = 0; i < 200 && !wait; i++) {
                wait = (await q(`
                    SELECT COALESCE(c.relname, l.locktype) AS relation, l.mode
                    FROM pg_catalog.pg_locks l LEFT JOIN pg_catalog.pg_class c ON c.oid = l.relation
                    JOIN pg_catalog.pg_database d ON d.oid = l.database AND d.datname = pg_catalog.current_database()
                    WHERE NOT l.granted AND l.pid <> $1`, [(holder as unknown as { processID: number }).processID]))[0]
                if (!wait) { await new Promise(res => setTimeout(res, 25)) }
            }
            await holder.query("ROLLBACK")
            return { wait: wait ?? "did not wait", result: await running }
        } finally {
            await holder.end()
        }
    }
    // End of a run: reads the import state from the base table, not _live (AccessShare); the first wait is the REFRESH after its own INSERT (really the advisory lock before it).
    await putRun("GOLD-RUN0-0000-0004", [{ uid: "GOLD-RUN0-IMP0-0005", status: "succeeded" }])
    const finishWait = await firstWait([
        `INSERT INTO ${SYSTEM_SCHEMA}.imports (uid, created_user_uid, status, plan) VALUES ('GOLD-HOLD-0000-0001', $1, 'canceled', '{}')`,
        `INSERT INTO ${SYSTEM_SCHEMA}.import_schedule_runs (uid, created_user_uid, schedule_uid, status) VALUES ('GOLD-HOLD-0000-0002', $1, 'GOLD-HOLD-0000-0003', 'canceled')`,
    ], () => FinishScheduleRunIfDone("GOLD-RUN0-0000-0004"))
    s8r["the end of a run does not read _live"] = { wait: finishWait.wait, status: (finishWait.result as { status: string } | null)?.status ?? null }
    // Enqueueing the next run: reads the last run from the base table inside the transaction (when _live was read, the first wait was the run's INSERT).
    const runWait = await firstWait([`LOCK TABLE ${SYSTEM_SCHEMA}.import_schedule_runs IN ACCESS EXCLUSIVE MODE`], () => RunSchedule(scheduleUid, true))
    const runWaitResult = runWait.result as Awaited<ReturnType<typeof RunSchedule>>
    if (runWaitResult.started && runWaitResult.import_id) { await settle(runWaitResult.import_id) }
    s8r["queueing the next run reads the last run from the base table"] = { wait: runWait.wait, started: runWaitResult.started ? "started" : runWaitResult.reason }
    takeSent()
    result["08r run ledger"] = s8r
    // Stops when the registrant is removed.
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${TEST_USER_UID}'`)
    s8["the registering user was removed"] = await RunSchedule(scheduleUid).then(r => r.started ? "started" : r.reason)
    s8["stop reason"] = (await getSchedule(ADMIN_USER) as any).disabled_reason
    await admin.query(`INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES ('${TEST_USER_UID}', 'user', '${WRITER}', 'writer@example.jp', 'writer')`)
    // Also stops when the user loses the role that may use URL imports (import.url.access).
    await call("imports", "put_schedules", WRITER_USER, [scheduleUid], { enabled: true })
    const appYaml = path.join(process.env.CONFIG_DIR!, "app.yaml")
    const appConfig = readFileSync(appYaml, "utf-8")
    const app = yaml.load(appConfig) as any
    writeFileSync(appYaml, yaml.dump({ ...app, import: { ...app.import, url: { ...app.import.url, access: "admin" } } }))
    Reload("app")
    try {
        s8["the role can no longer use URL import"] = await RunSchedule(scheduleUid).then(r => r.started ? "started" : r.reason)
        s8["stop reason (URL import)"] = (await getSchedule(ADMIN_USER) as any).disabled_reason
    } finally {
        writeFileSync(appYaml, appConfig)
        Reload("app")
    }
    s8["another user cannot delete"] = (await call("imports", "delete_schedules", OTHER_USER, [scheduleUid])).status
    s8["deletion"] = (await call("imports", "delete_schedules", WRITER_USER, [scheduleUid])).status
    s8["after the deletion"] = { get: await getSchedule(), jobs: await jobs() }
    result["08 schedules"] = s8

    // ---- 8b. Scenario references ----
    files.set("/town.csv", "code,name\n1,Aoba\n2,Izumi\n")
    const townBody = await scheduleBody(WRITER_USER, plan("towns", "town.csv"))
    const townScenario = townBody.scenario.uid
    const townRes = await call("imports", "post_schedules", WRITER_USER, [], townBody)
    const townUid = townRes.body.rows?.[0]?.uid
    const runTown = async () => {
        const r = await call("imports", "post_schedules", WRITER_USER, [townUid, "run"])
        if (r.status !== 202) { return errorOf(r) }
        const done = await settle(r.body.rows[0].import_id)
        return { status: done.status, error: done.error?.reason ?? null }
    }
    const townColumns = async () => (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'golden_s' AND table_name = 'towns' ORDER BY ordinal_position`)).map(r => r.column_name)
    const townSchedule = async () => shapeSchedule((await call("imports", "get_schedules", ADMIN_USER, [townUid])).body.rows?.[0])
    const s8b: Record<string, unknown> = {
        "registration (scenario name, source, target)": { status: townRes.status, ..._.pick(shapeSchedule(townRes.body.rows?.[0]), ["scenario", "scenario_title", "source", "target", "source_name"]) },
        "missing scenario": errorOf(await call("imports", "post_schedules", WRITER_USER, [], { ...townBody, scenario: { uid: "GOLD-NONE-0000-0001" } })),
        "scenario of a pack that is not installed": errorOf(await call("imports", "post_schedules", WRITER_USER, [], { ...townBody, scenario: { id: "golden.none" } })),
        "a user's scenario cannot be used for auto-fetch": errorOf(await call("imports", "post_schedules", WRITER_USER, [], { ...townBody, source: { type: "scenario", scopes: {} } })),
        "1st run": await runTown(),
        "columns": await townColumns(),
    }
    // An admin edits the scenario (renames a column) -> the schedule changes from the next run (always the latest, whoever edited).
    const townPlan = (await call("scenarios", "get_user", ADMIN_USER, [townScenario])).body.rows[0].plan
    // Before overwriting, shows other users' running schedules that use this scenario.
    const uses = async (user: typeof ADMIN_USER) => {
        const r = await call("scenarios", "get_user", user, [townScenario, "schedules"])
        return r.status === 200 ? r.body.rows ?? r.body : errorOf(r)
    }
    s8b["list before the overwrite (from admin: the owners' schedules show)"] = await uses(ADMIN_USER)
    s8b["list before the overwrite (the editor's own schedules do not show)"] = await uses(WRITER_USER)
    s8b["list before the overwrite (403 for someone who cannot edit)"] = await uses(OTHER_USER)
    s8b["admin edits the scenario"] = (await call("scenarios", "put_user", ADMIN_USER, [townScenario], {
        plan: { ...townPlan, columns: [{ source: "code", name: "code" }, { source: "name", name: "town_name" }] },
    })).status
    s8b["2nd run (with the edited scenario)"] = await runTown()
    s8b["columns (after the edit)"] = await townColumns()
    // When an admin edits another user's schedule, the check uses the owner's execution role. golden_s8 is writable by kazamap_app (the admin's effective role) but not by the owner (writer).
    await admin.query(`CREATE SCHEMA golden_s8 AUTHORIZATION kazamap_app`)
    s8b["admin changes it to a target the owner cannot write"] = errorOf(await call("imports", "put_schedules", ADMIN_USER, [townUid], { target: { schema: "golden_s8", table: "towns", if_exists: "replace" } }))
    s8b["admin stops it (the Plan is not looked at)"] = (await call("imports", "put_schedules", ADMIN_USER, [townUid], { enabled: false })).status
    s8b["admin resumes it"] = (await call("imports", "put_schedules", ADMIN_USER, [townUid], { enabled: true })).status
    // Deleting the scenario also stops the schedules that reference it.
    s8b["number of schedules in the scenario list"] = (await call("scenarios", "get_user", OTHER_USER)).body.rows.filter((r: any) => r.uid === townScenario).map((r: any) => r.schedule_count)
    takeSent()
    const deleted = await call("scenarios", "delete_user", WRITER_USER, [townScenario])
    s8b["delete the scenario"] = { status: deleted.status, stopped_schedules: deleted.body.rows?.[0]?.stopped_schedules }
    s8b["notification (the scenario was deleted)"] = takeSent()
    s8b["stopped schedule"] = _.pick(await townSchedule(), ["enabled", "disabled_reason", "scenario", "scenario_title", "next_run_at"])
    s8b["removed from BullMQ"] = (await jobs()).filter(j => j.schedule === nameOf("schedule", townUid))
    s8b["cannot resume with the same scenario"] = errorOf(await call("imports", "put_schedules", WRITER_USER, [townUid], { enabled: true }))
    s8b["cannot run now either"] = await runTown()
    // Choosing another scenario resumes it.
    const another = await scheduleBody(WRITER_USER, plan("towns", "town.csv"))
    const reselected = await call("imports", "put_schedules", WRITER_USER, [townUid], { scenario: another.scenario, enabled: true })
    s8b["resume with another scenario"] = { status: reselected.status, ..._.pick(shapeSchedule(reselected.body.rows?.[0]), ["enabled", "disabled_reason", "scenario", "scenario_title"]) }
    s8b["3rd run (with another scenario)"] = await runTown()
    s8b["columns (another scenario)"] = await townColumns()
    // A schedule stops when its scenario is missing at run time (deleted directly, or deleted before the stop).
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.import_scenarios SET deleted_at = clock_timestamp() WHERE uid = $1`, [another.scenario.uid])
    s8b["the scenario is missing at run time"] = await RunSchedule(townUid).then(r => r.started ? "started" : r.reason)
    s8b["stop reason (at run time)"] = (await townSchedule() as any).disabled_reason
    await call("imports", "delete_schedules", WRITER_USER, [townUid])
    result["08b scenario schedules"] = s8b

    // ---- 9. Notifications ----
    const test = await call("system", "post_notify", ADMIN_USER)
    result["09 notifications"] = {
        "test send": test.body.rows ?? test.body,
        "sent": takeSent(),
        "test sending is admin only": Services.system.post_notify[1],
        "settings (no credentials)": NotifyInfo(),
        "credentials are masked in the POST /setup response": MaskSecrets("app", {
            mail: { host: "smtp.example.jp", pass: "x", from: "a@b" },
            notify: {
                email: { to: ["admin@example.jp"] },
                webhooks: [{ type: "slack", url: "https://hooks" }, { type: "slack_bot", token: "xoxb", channel: "C1" }, { type: "json", url: "https://x", headers: { A: "b" } }],
            },
        }),
        "the message of a failed send does not show credentials": await (async () => {
            SetNotifyTransport({
                fetch: (async () => { throw new Error(`connect failed ${process.env.KZ_ENV_GOLDEN_SLACK_URL} ${process.env.KZ_ENV_GOLDEN_HOOK_TOKEN}`) }) as typeof fetch,
            })
            SetMailTransport({ send: async () => { throw new Error(`auth failed for kazamap / ${process.env.KZ_ENV_GOLDEN_SMTP_PASS}`) } })
            const r = await call("system", "post_notify", ADMIN_USER)
            return r.body.rows ?? r.body
        })(),
    }

    // ---- 10. External table intake ----
    await admin.query(`
        CREATE TABLE golden_s.ext_t (id int PRIMARY KEY, code text NOT NULL UNIQUE, a text, b text, UNIQUE (a, b));
        CREATE UNIQUE INDEX ext_t_partial ON golden_s.ext_t (b) WHERE b IS NOT NULL;
        CREATE UNIQUE INDEX ext_t_expr ON golden_s.ext_t (lower(a));
        ALTER TABLE golden_s.ext_t ADD CONSTRAINT ext_t_deferrable UNIQUE (code, a) DEFERRABLE;
        CREATE UNIQUE INDEX ext_t_include ON golden_s.ext_t (b, id) INCLUDE (a);
        CREATE TABLE golden_s.ext_p (id int, d date, v text, PRIMARY KEY (id, d)) PARTITION BY RANGE (d);
        CREATE TABLE golden_s.ext_p_2026 PARTITION OF golden_s.ext_p FOR VALUES FROM ('2026-01-01') TO ('2027-01-01');
        CREATE VIEW golden_s.ext_v AS SELECT * FROM golden_s.ext_t;
        CREATE TABLE golden_s.ext_nokey (code text);
        GRANT ALL ON golden_s.ext_t, golden_s.ext_p, golden_s.ext_v, golden_s.ext_nokey TO ${WRITER};
        CREATE SCHEMA golden_sx AUTHORIZATION ${OWNER};
        GRANT USAGE ON SCHEMA golden_sx TO ${WRITER};
        CREATE TABLE golden_sx.ext_u (id int PRIMARY KEY, v text);
        GRANT SELECT, INSERT, UPDATE ON golden_sx.ext_u TO ${WRITER};
    `)
    await call("tables", "post_scan", WRITER_USER)
    const extUid = async (schema: string, table: string) => (await q(`SELECT uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = $1 AND table_name = $2`, [schema, table]))[0]?.uid
    const extPlan = (table: string, target: Record<string, unknown>, patch: Record<string, unknown> = {}) =>
        plan(table, "ext.csv", { target: { schema: "golden_s", table, ...target }, ...patch })
    const check = async (p: unknown) => {
        const r = ParseImportPlan(p)
        if (!r.ok) { return { ok: false, issues: r.issues } }
        return (await CheckImportTarget(r.plan as any, WRITER, undefined, { external: true })) ?? "ok"
    }
    const s10: Record<string, unknown> = {}
    s10["Plan validation"] = {
        "conflict_key (append)": validate(extPlan("ext_t", { if_exists: "append", conflict_key: ["id"] })),
        "if_exists is error": validate(extPlan("ext_t", { conflict_key: ["id"] })),
        "append table": validate(extPlan("ext_t", { if_exists: "append", conflict_key: ["id"] }, { table_mode: "append", key_columns: ["id"] })),
        "together with fit_columns": validate(extPlan("ext_t", { if_exists: "append", conflict_key: ["id"], fit_columns: true })),
        "duplicated / not in the imported columns": validate(extPlan("ext_t", { if_exists: "append", conflict_key: ["id", "zzz", "id"] }, {
            columns: [{ source: "id", name: "id" }, { source: "code", name: "code" }],
        })),
        "a file's kz_uid can be a key as the src_kz_uid column": validate(extPlan("ext_t", { if_exists: "append", conflict_key: ["src_kz_uid"] }, {
            columns: [{ source: "kz_uid", name: "src_kz_uid" }],
        })),
    }
    const keys: Record<string, unknown> = {}
    for (const [schema, table] of [["golden_s", "ext_t"], ["golden_s", "ext_p"], ["golden_s", "ext_v"], ["golden_s", "ext_nokey"], ["golden_sx", "ext_u"]]) {
        keys[table] = unwrap((await call("tables", "get_index", WRITER_USER, [await extUid(schema, table)])).body).conflict_keys
    }
    s10["key candidates (conflict_keys of GET /tables/:uid)"] = keys
    s10["intake verdicts (CheckImportTarget)"] = {
        "append (no key)": await check(extPlan("ext_t", { if_exists: "append" })),
        "update by key (primary key)": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["id"] })),
        "update by key (NOT NULL UNIQUE)": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["code"] })),
        "update by key (UNIQUE allowing NULL, different order)": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["b", "a"] })),
        "update by key (INCLUDE columns are not part of the key)": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["b", "id"] })),
        "a partial index cannot be a key": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["b"] })),
        "a deferrable constraint cannot be a key": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["code", "a"] })),
        "a column without an index": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["a"] })),
        "only part of a key": await check(extPlan("ext_t", { if_exists: "append", conflict_key: ["a", "b", "id"] })),
        "update by key + delete (replace)": await check(extPlan("ext_t", { if_exists: "replace", conflict_key: ["id"] })),
        "replace without a key (recreate)": await check(extPlan("ext_t", { if_exists: "replace" })),
        "fit_columns (ADD COLUMN)": await check(extPlan("ext_t", { if_exists: "append", fit_columns: true })),
        "append table (kz_ columns)": await check(extPlan("ext_t", { if_exists: "append" }, { table_mode: "append", key_columns: ["id"] })),
        "append to a partitioned table": await check(extPlan("ext_p", { if_exists: "append" })),
        "update by key on a partitioned table": await check(extPlan("ext_p", { if_exists: "append", conflict_key: ["d", "id"] })),
        "view": await check(extPlan("ext_v", { if_exists: "append" })),
        "append to a table without a key": await check(extPlan("ext_nokey", { if_exists: "append" })),
        "update by key on a table without a key": await check(extPlan("ext_nokey", { if_exists: "append", conflict_key: ["code"] })),
        "table in a schema where CREATE is not allowed": await check(plan("ext_u", "ext.csv", { target: { schema: "golden_sx", table: "ext_u", if_exists: "append", conflict_key: ["id"] } })),
        "new table in a schema where CREATE is not allowed": await check(plan("new_t", "ext.csv", { target: { schema: "golden_sx", table: "new_t", if_exists: "append" } })),
        "conflict_key on a new table": await check(extPlan("ext_new", { if_exists: "append", conflict_key: ["id"] })),
        "conflict_key on a kazamap table": await check(extPlan("stations", { if_exists: "append", conflict_key: ["code"] })),
        "append to a kazamap table (as before)": await check(extPlan("stations", { if_exists: "append" })),
    }
    // Intake (POST /imports) uses the same verdict.
    s10["POST /imports intake"] = {
        "replace without a key": errorOf(await postImport(WRITER_USER, extPlan("ext_t", { if_exists: "replace" }))),
        "fit_columns": errorOf(await postImport(WRITER_USER, extPlan("ext_t", { if_exists: "append", fit_columns: true }))),
        "view": errorOf(await postImport(WRITER_USER, extPlan("ext_v", { if_exists: "append" }))),
        "split by the world mesh": errorOf(await postImport(WRITER_USER, extPlan("ext_t", { if_exists: "append" }, {
            geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 }, split: { level: 3 },
        }))),
    }
    s10["tables_info stays external"] = await q(`SELECT table_name, type, table_type FROM ${SYSTEM_SCHEMA}.tables_info_live
        WHERE table_schema IN ('golden_s', 'golden_sx') AND table_name LIKE 'ext%' ORDER BY table_schema, table_name`)
    result["10 intake for external tables"] = s10

    // ---- 11. Writes to external tables ----
    await admin.query(`
        CREATE TABLE golden_s.ext_w (
            id int PRIMARY KEY, code text NOT NULL, name text, note text DEFAULT 'none', seq bigserial, upd int NOT NULL DEFAULT 0
        );
        CREATE FUNCTION golden_s.ext_w_touch() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF TG_OP = 'UPDATE' THEN NEW.upd := OLD.upd + 1; ELSE NEW.note := 'by trigger'; END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER ext_w_touch BEFORE INSERT OR UPDATE ON golden_s.ext_w FOR EACH ROW EXECUTE FUNCTION golden_s.ext_w_touch();
        CREATE TABLE golden_s.ext_r (id int PRIMARY KEY, v text);
        ALTER TABLE golden_s.ext_r ENABLE ROW LEVEL SECURITY;
        CREATE POLICY ext_r_ins ON golden_s.ext_r FOR INSERT TO ${WRITER} WITH CHECK (v <> 'deny');
        CREATE TABLE golden_s.ext_g (id int PRIMARY KEY, g geometry(Point, 3857));
        CREATE TABLE golden_s.ext_geog (id int PRIMARY KEY, g geography(Point, 4326));
        CREATE TABLE golden_s.ext_gen (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, code text);
        GRANT ALL ON golden_s.ext_w, golden_s.ext_g, golden_s.ext_geog, golden_s.ext_gen TO ${WRITER};
        GRANT USAGE ON SEQUENCE golden_s.ext_w_seq_seq TO ${WRITER};
        GRANT SELECT, INSERT ON golden_s.ext_r TO ${WRITER};
    `)
    await call("tables", "post_scan", WRITER_USER)
    const csv = (name: string, body: string) => { files.set(`/${name}`, body) }
    const ext = (table: string, file: string, target: Record<string, unknown>, patch: Record<string, unknown> = {}) =>
        runImport(WRITER_USER, plan(table, file, { target: { schema: "golden_s", table, ...target }, ...patch }))
    const shape = async (table: string) => {
        const r = await relInfo(table)
        const checks = await q(`SELECT conname::text, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conrelid = $1::oid ORDER BY conname`, [r.oid])
        const triggers = await q(`SELECT tgname::text FROM pg_trigger WHERE tgrelid = $1::oid AND NOT tgisinternal ORDER BY tgname`, [r.oid])
        return { ...r, checks, triggers }
    }
    const s11: Record<string, unknown> = {}
    const extBefore = await shape("ext_w")
    csv("w1.csv", "id,code,name\n1,a,Alpha\n2,b,Beta\n")
    s11["append (no key)"] = await ext("ext_w", "w1.csv", { if_exists: "append" })
    s11["after the append (defaults, sequences, INSERT triggers)"] = await contents("ext_w", "id")
    s11["append the same keys again (fails on the PG primary key)"] = await ext("ext_w", "w1.csv", { if_exists: "append" })
    csv("w2.csv", "id,code,name\n2,b,Beta\n3,c,Gamma\n1,a,ALPHA\n")
    s11["update by key (append)"] = await ext("ext_w", "w2.csv", { if_exists: "append", conflict_key: ["id"] })
    s11["after the update by key (rows with the same values do not fire UPDATE triggers)"] = await contents("ext_w", "id")
    csv("w3.csv", "code,id,name\na,1,ALPHA\nc,3,Gamma2\n")
    s11["update by key + delete (replace; column order is ignored)"] = await ext("ext_w", "w3.csv", { if_exists: "replace", conflict_key: ["id"] })
    s11["after the deletion"] = await contents("ext_w", "id")
    csv("w4.csv", "id,code,name\n,z,Zed\n")
    s11["empty key"] = await ext("ext_w", "w4.csv", { if_exists: "append", conflict_key: ["id"] })
    csv("w5.csv", "id,code,name\n7,x,X\n7,y,Y\n")
    s11["duplicate keys"] = await ext("ext_w", "w5.csv", { if_exists: "append", conflict_key: ["id"] })
    csv("w6.csv", "id,code,extra\n8,h,H\n")
    s11["column only in the file"] = await ext("ext_w", "w6.csv", { if_exists: "append" })
    csv("w7.csv", "id,name\n9,Nine\n")
    s11["NOT NULL column missing"] = await ext("ext_w", "w7.csv", { if_exists: "append" })
    csv("w8.csv", "kz_uid,id,code\nAAAA-BBBB-CCCC-DDDD,10,k\n")
    s11["the file's kz_uid is the src_kz_uid column (not in the table)"] = await ext("ext_w", "w8.csv", { if_exists: "append" })
    s11["replace without a key (not recreated)"] = await ext("ext_w", "w1.csv", { if_exists: "replace" })
    s11["definition unchanged (oid, columns, privileges, indexes, constraints, triggers)"] = _.isEqual(extBefore, await shape("ext_w")) ? "same" : { before: extBefore, after: await shape("ext_w") }
    s11["final contents"] = await contents("ext_w", "id")

    // Lock: if another connection holds a row lock, the import fails as locked after lock_timeout (ingest uses 5s).
    const holder = new pg.Client({ connectionString: SUPERUSER_URL })
    await holder.connect()
    try {
        await holder.query("BEGIN")
        await holder.query("SELECT * FROM golden_s.ext_w WHERE id = 1 FOR UPDATE")
        csv("w9.csv", "id,code,name\n1,a,LOCKED\n")
        s11["cannot wait for the row lock"] = await ext("ext_w", "w9.csv", { if_exists: "append", conflict_key: ["id"] })
    } finally {
        await holder.query("ROLLBACK").catch(() => undefined)
        await holder.end()
    }

    // RLS (no SELECT policy, so the written rows are invisible to WRITER); update by a key of a table without UPDATE privilege.
    csv("r1.csv", "id,v\n1,ok\n")
    s11["RLS (passes WITH CHECK)"] = await ext("ext_r", "r1.csv", { if_exists: "append" })
    csv("r2.csv", "id,v\n2,deny\n")
    s11["RLS (hits WITH CHECK)"] = await ext("ext_r", "r2.csv", { if_exists: "append" })
    s11["update by key on a table without UPDATE privilege"] = await ext("ext_r", "r1.csv", { if_exists: "append", conflict_key: ["id"] })
    s11["RLS contents"] = await q("SELECT * FROM golden_s.ext_r ORDER BY id")

    // Geometry: converted to the column's SRID and to geography. The column name is the Plan's geometry.column, not the file's column.
    csv("g1.csv", "id,lon,lat\n1,139.7671,35.6812\n")
    const lonlat = { geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "g" }, columns: [{ source: "id", name: "id" }] }
    s11["append converting to geometry(Point, 3857)"] = await ext("ext_g", "g1.csv", { if_exists: "append", conflict_key: ["id"] }, lonlat)
    s11["append to geography(Point, 4326)"] = await ext("ext_geog", "g1.csv", { if_exists: "append", conflict_key: ["id"] }, lonlat)
    s11["the same shape again (unchanged)"] = await ext("ext_g", "g1.csv", { if_exists: "append", conflict_key: ["id"] }, lonlat)
    s11["geometry contents"] = {
        ext_g: await q("SELECT id, ST_SRID(g) AS srid, round(ST_X(g)::numeric, 1) AS x, round(ST_Y(g)::numeric, 1) AS y FROM golden_s.ext_g"),
        ext_geog: await q("SELECT id, ST_AsText(g) AS g FROM golden_s.ext_geog"),
    }
    csv("g2.csv", "id\n2\n")
    s11["file without geometry (the table's geometry column is not written)"] = await ext("ext_g", "g2.csv", { if_exists: "append" })
    s11["writing a shape into a non-geometry column"] = await ext("ext_w", "g1.csv", { if_exists: "append" }, { ...lonlat, geometry: { ...lonlat.geometry, column: "name" } })

    // partitioned and GENERATED ALWAYS
    csv("p1.csv", "id,d,v\n1,2026-05-01,a\n")
    s11["update by key on a partitioned table"] = await ext("ext_p", "p1.csv", { if_exists: "append", conflict_key: ["id", "d"] })
    csv("p2.csv", "id,d,v\n2,2025-05-01,b\n")
    s11["row that fits no partition"] = await ext("ext_p", "p2.csv", { if_exists: "append" })
    csv("n1.csv", "id,code\n1,a\n")
    s11["writing to a GENERATED ALWAYS column"] = await ext("ext_gen", "n1.csv", { if_exists: "append" })
    csv("n2.csv", "code\na\n")
    s11["not writing the GENERATED ALWAYS column"] = await ext("ext_gen", "n2.csv", { if_exists: "append" })
    // Columns whose values cannot be written (generated_columns of GET /tables/:uid): only GENERATED ALWAYS identity and generated columns (BY DEFAULT is writable).
    await admin.query(`CREATE TABLE golden_s.ext_gen2 (id int GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, v int, w int GENERATED ALWAYS AS (v * 2) STORED);
        GRANT ALL ON golden_s.ext_gen2 TO ${WRITER};`)
    await call("tables", "post_scan", WRITER_USER)
    const generatedOf = async (table: string) => unwrap((await call("tables", "get_index", WRITER_USER, [await extUid("golden_s", table)])).body).generated_columns
    s11["columns that cannot be written (generated_columns)"] = { ext_gen: await generatedOf("ext_gen"), ext_gen2: await generatedOf("ext_gen2"), ext_w: await generatedOf("ext_w") }
    // Per-row BEFORE INSERT trigger (before_insert_trigger of GET /tables/:uid), used to turn the red for non-nullable columns yellow. ext_w is BEFORE INSERT OR UPDATE.
    const triggerOf = async (table: string) => unwrap((await call("tables", "get_index", WRITER_USER, [await extUid("golden_s", table)])).body).before_insert_trigger
    s11["BEFORE INSERT triggers (before_insert_trigger)"] = { ext_w: await triggerOf("ext_w"), ext_gen2: await triggerOf("ext_gen2") }

    // A keyless append COPYs straight into the target (RLS, GENERATED ALWAYS and geometry conversion need a temp table as above):
    // rows skipped by a trigger are not counted; a column's SRID modifier is applied to WKB without an SRID.
    await admin.query(`
        CREATE TABLE golden_s.ext_skip (id int PRIMARY KEY, code text);
        CREATE FUNCTION golden_s.ext_skip_fn() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.code = 'skip' THEN RETURN NULL; END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER ext_skip_fn BEFORE INSERT ON golden_s.ext_skip FOR EACH ROW EXECUTE FUNCTION golden_s.ext_skip_fn();
        CREATE TABLE golden_s.ext_g4 (id int PRIMARY KEY, g geometry(Point, 4326));
        GRANT ALL ON golden_s.ext_skip, golden_s.ext_g4 TO ${WRITER};
    `)
    await call("tables", "post_scan", WRITER_USER)
    csv("k1.csv", "id,code\n1,a\n2,skip\n3,c\n")
    s11["direct COPY (rows skipped by a trigger are not counted)"] = await ext("ext_skip", "k1.csv", { if_exists: "append" })
    s11["after the direct COPY"] = await q("SELECT * FROM golden_s.ext_skip ORDER BY id")
    s11["direct COPY (a 4326 shape into geometry(Point, 4326))"] = await ext("ext_g4", "g1.csv", { if_exists: "append" }, lonlat)
    s11["shape after the direct COPY"] = await q("SELECT id, ST_SRID(g) AS srid, ST_AsText(g) AS g FROM golden_s.ext_g4")

    // Legacy inheritance (INHERITS) parent, geometry key, rules, and a key missing from the file.
    await admin.query(`
        CREATE TABLE golden_s.ext_par (id int PRIMARY KEY, v text);
        CREATE TABLE golden_s.ext_chd () INHERITS (golden_s.ext_par);
        INSERT INTO golden_s.ext_par VALUES (1, 'p1'), (2, 'p2');
        INSERT INTO golden_s.ext_chd VALUES (50, 'child');
        CREATE TABLE golden_s.ext_gk (g geometry(Point, 3857) PRIMARY KEY, v text, lon float8, lat float8);
        CREATE TABLE golden_s.ext_rule (id int PRIMARY KEY, v text);
        CREATE TABLE golden_s.ext_rule_log (id int, v text);
        CREATE RULE ext_rule_log AS ON INSERT TO golden_s.ext_rule DO ALSO INSERT INTO golden_s.ext_rule_log VALUES (NEW.id, NEW.v);
        GRANT ALL ON golden_s.ext_par, golden_s.ext_chd, golden_s.ext_gk, golden_s.ext_rule, golden_s.ext_rule_log TO ${WRITER};
    `)
    await call("tables", "post_scan", WRITER_USER)
    csv("i1.csv", "id,v\n1,P1\n")
    s11["update by key + delete on an inheritance parent (child rows are not deleted)"] = await ext("ext_par", "i1.csv", { if_exists: "replace", conflict_key: ["id"] })
    s11["contents of the inheritance parent and child"] = { par: await q("SELECT * FROM ONLY golden_s.ext_par ORDER BY id"), chd: await q("SELECT * FROM golden_s.ext_chd ORDER BY id") }
    csv("gk.csv", "v,lon,lat\nx,139.7671,35.6812\n")
    // With columns, Plan validation does not allow a geometry column as the key (key_not_found), so use a Plan without columns.
    const gk = { geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "g" } }
    s11["update by key + delete with a geometry key (1st run)"] = await ext("ext_gk", "gk.csv", { if_exists: "replace", conflict_key: ["g"] }, gk)
    s11["update by key + delete with a geometry key (2nd run deletes nothing)"] = await ext("ext_gk", "gk.csv", { if_exists: "replace", conflict_key: ["g"] }, gk)
    csv("u1.csv", "id,v\n1,a\n")
    s11["append to a table with an INSERT rule (no direct COPY; the rule fires)"] = await ext("ext_rule", "u1.csv", { if_exists: "append" })
    s11["rule log"] = await q("SELECT * FROM golden_s.ext_rule_log ORDER BY id")
    s11["update by key on a table with an INSERT rule"] = await ext("ext_rule", "u1.csv", { if_exists: "append", conflict_key: ["id"] })
    csv("u2.csv", "v\nb\n")
    s11["the key column is not in the file"] = await ext("ext_par", "u2.csv", { if_exists: "append", conflict_key: ["id"] })

    s11["tables_info stays external"] = await q(`SELECT table_name, type, table_type FROM ${SYSTEM_SCHEMA}.tables_info_live
        WHERE table_schema = 'golden_s' AND table_name IN ('ext_w', 'ext_r', 'ext_g', 'ext_geog', 'ext_p', 'ext_gen') ORDER BY table_name`)
    s11["table_uid of the import record is the external table's uid"] = nameOf("table", await extUid("golden_s", "ext_w"))
    result["11 writing to external tables"] = s11

    // ---- 12. Scheduled imports into external tables (update by key and keyless append both work) ----
    await admin.query(`CREATE TABLE golden_s.ext_s (id int PRIMARY KEY, v text); GRANT ALL ON golden_s.ext_s TO ${WRITER};
        CREATE TABLE golden_s.ext_s2 (id int, v text); GRANT ALL ON golden_s.ext_s2 TO ${WRITER};`)
    await call("tables", "post_scan", WRITER_USER)
    csv("s1.csv", "id,v\n1,a\n2,b\n")
    const s12: Record<string, unknown> = {}
    const extSchedule = async (table: string, target: Record<string, unknown>) => {
        const created = await call("imports", "post_schedules", WRITER_USER, [], {
            ...await scheduleBody(WRITER_USER, plan(table, "s1.csv", { target: { schema: "golden_s", table, ...target } })),
        })
        const uid = created.body.rows?.[0]?.uid ?? created.body.uid
        if (!uid) { return { registered: errorOf(created) } }
        const run = async () => {
            const r = await call("imports", "post_schedules", WRITER_USER, [uid, "run"])
            if (r.status !== 202) { return errorOf(r) }
            const done = await settle(r.body.rows[0].import_id)
            return { status: done.status, error: done.error?.reason ?? null, sync: done.summary?.sync ?? null }
        }
        const first = await run()
        csv("s1.csv", "id,v\n1,a\n2,B\n3,c\n")
        const second = await run()
        csv("s1.csv", "id,v\n1,a\n2,b\n")
        const record = (await call("imports", "get_schedules", WRITER_USER, [uid])).body
        const table_uid = nameOf("table", (record.rows?.[0] ?? record).table_uid)
        await call("imports", "delete_schedules", WRITER_USER, [uid])
        return { registered: created.status, first, second, table_uid }
    }
    s12["update by key"] = await extSchedule("ext_s", { if_exists: "append", conflict_key: ["id"] })
    s12["contents after the update by key"] = await q("SELECT * FROM golden_s.ext_s ORDER BY id")
    // A keyless append duplicates rows (the user's responsibility).
    s12["append without a key"] = await extSchedule("ext_s2", { if_exists: "append" })
    s12["contents after the append without a key (duplicates)"] = await q("SELECT * FROM golden_s.ext_s2 ORDER BY id, v")
    s12["the table_uid opened on My Page is the external table's uid"] = {
        ext_s: nameOf("table", await extUid("golden_s", "ext_s")), ext_s2: nameOf("table", await extUid("golden_s", "ext_s2")),
    }
    s12["replace without a key cannot be registered"] = errorOf(await call("imports", "post_schedules", WRITER_USER, [], {
        ...await scheduleBody(WRITER_USER, plan("ext_s", "s1.csv", { target: { schema: "golden_s", table: "ext_s", if_exists: "replace" } })),
    }))
    result["12 schedules to external tables"] = s12

    // ---- 13. Dropping a kazamap table and recreating it with the same name (without kz_ columns it is re-registered as an external table) ----
    const s13: Record<string, unknown> = {}
    csv("re.csv", "id,v\n1,a\n")
    const infoOf = async (table: string) => (await q(`SELECT type, table_type, (SELECT pg_catalog.count(*) FROM ${SYSTEM_SCHEMA}.tables_info_live x
        WHERE x.table_schema = 'golden_s' AND x.table_name = $1)::int AS rows FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_s' AND table_name = $1`, [table]))
    s13["imported (kazamap)"] = { import: await runImport(WRITER_USER, plan("kz_re", "re.csv")), info: await infoOf("kz_re") }
    const reUid = await extUid("golden_s", "kz_re")
    s13["same uid after the replace (swap)"] = { import: await runImport(WRITER_USER, plan("kz_re", "re.csv", { target: { schema: "golden_s", table: "kz_re", if_exists: "replace" } })), same_uid: await extUid("golden_s", "kz_re") === reUid, info: await infoOf("kz_re") }
    await admin.query(`DROP TABLE golden_s.kz_re; CREATE TABLE golden_s.kz_re (id int PRIMARY KEY, v text); GRANT ALL ON golden_s.kz_re TO ${WRITER};`)
    await call("tables", "post_scan", WRITER_USER)
    s13["recreated (no kz_ columns)"] = { same_uid: await extUid("golden_s", "kz_re") === reUid, info: await infoOf("kz_re") }
    s13["replace into the recreated table is not_imported"] = await runImport(WRITER_USER, plan("kz_re", "re.csv", { target: { schema: "golden_s", table: "kz_re", if_exists: "replace" } }))
    result["13 recreating a kazamap table"] = s13

    // ---- 14. Whole schedules ----
    const s14: Record<string, unknown> = {}
    // Replaced the endpoint that cannot send, so restore it.
    SetNotifyTransport({ fetch: fetchStub as typeof fetch })
    SetMailTransport({ send: async (_mail, message) => { sent.push({ channel: "email", ...message }) } })
    const zip = (name: string, entries: Record<string, string>) => {
        files.set(`/${name}`, zipSync(Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, strToU8(v)]))))
    }
    const shopsPlan = { format: "csv", geometry: { type: "none" }, defaultTable: "shops", fileImportable: true }
    const otherPlan = { format: "csv", geometry: { type: "none" }, columns: [{ source: "id", name: "id" }, { source: "label", name: "label" }], defaultTable: "other", fileImportable: true }
    const wholeScenario = await call("scenarios", "post_user", WRITER_USER, [], {
        title: "Shops zip (whole)",
        tables: [{ rule: 0, match: null, plan: shopsPlan }, { rule: null, match: { format: "csv", columns: ["id", "label"] }, plan: otherPlan }],
        series_rules: { version: 1, groups: [{ match_re: "shops_(\\d{4})_\\d+\\.csv", series: "shops_{1}" }] },
    })
    const wholeUid = wholeScenario.body.rows[0].uid as string
    const oneScenario = (await call("scenarios", "post_user", WRITER_USER, [], { title: "1 table", plan: shopsPlan })).body.rows[0].uid as string
    zip("shops.zip", {
        "shops_2024_01.csv": "code,name\n1,a\n2,b\n",
        "shops_2024_02.csv": "code,name\n3,c\n",
        "shops_2025_01.csv": "code,name\n4,d\n",
        "other.csv": "id,label,extra\n1,x,y\n",
        "misc.csv": "p,q\n1,2\n",
        "readme.txt": "this is a readme",
    })
    // A table with the same name as shops_2025 (made by another import) is not in the target table. The new series becomes shops_2025_2.
    await admin.query(`CREATE TABLE golden_s.shops_2025 (v text); GRANT ALL ON golden_s.shops_2025 TO ${WRITER};`)
    const wholeBody = (extra: Record<string, unknown> = {}) => ({
        scenario: { uid: wholeUid }, source: { type: "url", url: `${BASE}/shops.zip` },
        targets: { schema: "golden_s", if_exists: "replace", tables: [{ series: "shops_2024", table: "w_shops_2024" }, { series: "other", table: "w_other" }] },
        pattern: "0 3 * * *", timezone: "Asia/Tokyo", ...extra,
    })
    s14["registration checks"] = {
        "both target and targets -> 400": errorOf(await call("imports", "post_schedules", WRITER_USER, [], { ...wholeBody(), target: { schema: "golden_s", table: "x", if_exists: "replace" } })),
        "the same table twice -> 400": errorOf(await call("imports", "post_schedules", WRITER_USER, [], wholeBody({
            targets: { schema: "golden_s", if_exists: "replace", tables: [{ series: "a", table: "t1" }, { series: "b", table: "T1" }] },
        }))),
        "targets on a 1-table scenario -> invalid_plan": errorOf(await call("imports", "post_schedules", WRITER_USER, [], wholeBody({ scenario: { uid: oneScenario } }))),
        "target on a whole scenario -> invalid_plan": errorOf(await call("imports", "post_schedules", WRITER_USER, [], {
            scenario: { uid: wholeUid }, source: { type: "url", url: `${BASE}/shops.zip` }, target: { schema: "golden_s", table: "x", if_exists: "replace" },
            pattern: "0 3 * * *", timezone: "Asia/Tokyo",
        })),
        "spreadsheet URL -> invalid_plan": errorOf(await call("imports", "post_schedules", WRITER_USER, [], wholeBody({ source: { type: "url", url: `${BASE}/shops.zip`, service: "google_sheets" } }))),
        "missing schema -> schema_not_found": errorOf(await call("imports", "post_schedules", WRITER_USER, [], wholeBody({ targets: { schema: "golden_nope", if_exists: "replace", tables: [] } }))),
    }
    const createdWhole = await call("imports", "post_schedules", WRITER_USER, [], wholeBody())
    const wholeSchedule = createdWhole.body.rows[0].uid as string
    const pickSchedule = (r: any) => _.pick(r, ["target", "targets", "target_schema", "target_table", "target_tables", "scenario_title"])
    s14["registration"] = { status: createdWhole.status, schedule: pickSchedule(createdWhole.body.rows[0]) }

    /** Waits until the run ends (the run job and the import jobs it enqueued are done, and the notification has been sent). */
    const settleRun = async (runId: string) => {
        for (let i = 0; i < 600; i++) {
            const r = await call("imports", "get_schedules", WRITER_USER, [wholeSchedule, "runs", runId])
            const rec = r.body.rows?.[0] ?? r.body
            if (rec.status !== "running" && ["completed", "failed", "unknown"].includes(await GetIngestQueue().getJobState(`run-${runId}`))) {
                for (const imp of rec.imports) { await settle(imp.import_id) }
                return rec
            }
            await new Promise(res => setTimeout(res, 50))
        }
        throw new Error(`run did not finish: ${runId}`)
    }
    const runView = (rec: any) => ({
        status: rec.status, stage: rec.stage, error: rec.error, manual: rec.manual, progress: rec.progress,
        summary: rec.summary && { ...rec.summary, tables: rec.summary.tables.map((t: any) => ({ ...t, import_id: nameOf("import", t.import_id) })) },
        imports: rec.imports.map((i: any) => ({ import_id: nameOf("import", i.import_id), status: i.status, error: i.error?.reason ?? null, target: `${i.target_schema}.${i.target_table}`, row_count: i.row_count })),
    })
    takeSent()
    const started = await call("imports", "post_schedules", WRITER_USER, [wholeSchedule, "run"])
    s14["run-now response (import_id is null for a whole run)"] = { status: started.status, import_id: started.body.rows[0].import_id, run_id: nameOf("run", started.body.rows[0].run_id) }
    const run1 = await settleRun(started.body.rows[0].run_id)
    s14["1st run (run)"] = runView(run1)
    s14["Plans of the 1st run's imports (import the uploaded file and use the fetched file)"] = (await Promise.all(run1.imports.map((i: any) => getImport(i.import_id))))
        .map((r: any) => ({ source: r.plan.source, target: r.plan.target, user_scenario: r.plan.user_scenario ? "<set>" : null, source_name: r.source_name?.replace(BASE, "<base>") }))
    s14["table contents after the 1st run"] = {
        w_shops_2024: await q("SELECT code, name FROM golden_s.w_shops_2024 ORDER BY code"),
        shops_2025_2: await q("SELECT code, name FROM golden_s.shops_2025_2 ORDER BY code"),
        w_other: await q("SELECT id, label FROM golden_s.w_other ORDER BY id"),
        "shops_2025 (another table) is left alone": await q("SELECT * FROM golden_s.shops_2025"),
    }
    s14["a new series was added to the target table"] = pickSchedule((await call("imports", "get_schedules", WRITER_USER, [wholeSchedule])).body.rows[0])
    s14["1st run notification (the routing changed)"] = takeSent().filter((m: any) => m.channel === "json")
    const infoUid = await extUid("golden_s", "w_shops_2024")
    s14["the whole-run schedule can be found from the info tab (?table=)"] = (await call("imports", "get_schedules", WRITER_USER, [], {}, { table: infoUid })).body.rows.map((r: any) => r.uid === wholeSchedule)
    // Same zip once more: the new series is looked up from the target table (no new table), and the files not imported equal the previous run, so no change notification is sent.
    const run1b = await settleRun((await call("imports", "post_schedules", WRITER_USER, [wholeSchedule, "run"])).body.rows[0].run_id)
    s14["2nd run of the same zip (no new tables, no change notification)"] = {
        status: run1b.status, tables: run1b.summary.tables.map((t: any) => `${t.table}${t.created ? "(new)" : ""}`),
        notified: takeSent().filter((m: any) => m.channel === "json"),
    }

    // 2nd run: no group matches the column names found by preread, and no rule matches the zip -> nothing enqueued, fails.
    zip("shops.zip", { "misc.csv": "p,q\n1,2\n" })
    const started2 = await call("imports", "post_schedules", WRITER_USER, [wholeSchedule, "run"])
    s14["2nd run (run; nothing matches)"] = runView(await settleRun(started2.body.rows[0].run_id))
    s14["2nd run notification (failed)"] = takeSent().filter((m: any) => m.channel === "json")
    // 3rd run: not a zip.
    files.set("/shops.zip", "not,a,zip\n")
    const started3 = await call("imports", "post_schedules", WRITER_USER, [wholeSchedule, "run"])
    s14["3rd run (run; not a zip)"] = runView(await settleRun(started3.body.rows[0].run_id))
    takeSent()
    // Two failures in a row, so it stops.
    s14["stops after consecutive failures"] = _.pick((await call("imports", "get_schedules", WRITER_USER, [wholeSchedule])).body.rows[0], ["enabled", "disabled_reason", "consecutive_failures"])

    // A run stuck mid-fetch without a job (e.g. Redis wiped) is failed by the sweep; a re-picked run's job fails.
    const lostRun = (await q(`INSERT INTO ${SYSTEM_SCHEMA}.import_schedule_runs (schedule_uid, manual, status, stage, started_at)
        VALUES ($1, true, 'running', 'downloading', clock_timestamp()) RETURNING uid`, [wholeSchedule]))[0].uid
    const settledEarly = await SettleScheduleRuns()
    const settledLate = await SettleScheduleRuns(Date.now() + 11 * 60 * 1000)
    s14["a run without a job fails by cleanup after 10 minutes"] = {
        early: settledEarly.includes(lostRun), late: settledLate.includes(lostRun),
        run: _.pick((await call("imports", "get_schedules", WRITER_USER, [wholeSchedule, "runs", lostRun])).body.rows[0], ["status", "stage", "error"]),
    }
    const stalledRun = (await q(`INSERT INTO ${SYSTEM_SCHEMA}.import_schedule_runs (schedule_uid, manual, status, stage, started_at)
        VALUES ($1, true, 'running', 'downloading', clock_timestamp()) RETURNING uid`, [wholeSchedule]))[0].uid
    await ProcessScheduleRun(stalledRun, 2, async () => undefined)
    s14["the job of a re-picked run fails (interrupted)"] = _.pick((await call("imports", "get_schedules", WRITER_USER, [wholeSchedule, "runs", stalledRun])).body.rows[0], ["status", "stage", "error"])
    takeSent()
    // A run after enqueueing imports (importing) is not failed by a re-pick or the sweep (the end of the imports finishes the run).
    const importingRun = (await q(`INSERT INTO ${SYSTEM_SCHEMA}.import_schedule_runs (schedule_uid, manual, status, stage, started_at)
        VALUES ($1, true, 'running', 'importing', clock_timestamp()) RETURNING uid`, [wholeSchedule]))[0].uid
    await ProcessScheduleRun(importingRun, 2, async () => undefined)
    s14["a run already queued does not fail when re-picked"] = {
        fail: await FailScheduleRun(importingRun, { reason: "internal_error", message: "lost" }),
        run: _.pick((await call("imports", "get_schedules", WRITER_USER, [wholeSchedule, "runs", importingRun])).body.rows[0], ["status", "stage", "error"]),
    }
    await UpdateScheduleRun(importingRun, { status: "canceled" })
    takeSent()

    // Sort and apply (pure function): two unnamed groups, an existing name, and a new series colliding with a target-table name.
    const sf = (p: string, columns: string[]) => ({ path: p, format: "csv", content: { shape: null, columns, srid: null } })
    const si = (p: string, columns: string[]) => ({ input: p, kind: "data" as const, format: "csv", entries: [p], status: "done" as const, error: null,
        core: { shape: null, columns: columns.map(name => ({ name, type: "VARCHAR" })), encoding: null, srid: { srid: null, source: null }, problem: null } })
    const ids = ["id", "label"]
    s14["grouping and matching (GroupWholeRun)"] = GroupWholeRun({
        files: [sf("2024.csv", ids), sf("dir/2025.csv", [...ids, "x"]), sf("abc.csv", ids), sf("w_taken.csv", ids)],
        inputs: [si("2024.csv", ids), si("dir/2025.csv", [...ids, "x"]), si("abc.csv", ids), si("w_taken.csv", ids)],
        tables: [{ rule: null, match: { format: "csv", columns: ids }, plan: otherPlan } as any],
        rules: null,
        targets: { schema: "golden_s", if_exists: "replace", tables: [{ series: null, table: "first_null" }, { series: "abc", table: "w_taken" }] },
        existing: new Set(["shop_data", "shop_data_2"]),
        zipFilename: "Shop Data.zip",
    })
    // Two unnamed groups (digit-only file names): applied in order of appearance to the target table's null rows. With one null row, the second is a new table.
    const ab = ["a", "b"], cd = ["c", "d"]
    const unnamedFiles = { files: [sf("01.csv", ab), sf("02.csv", ab), sf("03.csv", cd), sf("04.csv", cd)], inputs: [si("01.csv", ab), si("02.csv", ab), si("03.csv", cd), si("04.csv", cd)] }
    const unnamedTables = [{ rule: null, match: { format: "csv", columns: ab }, plan: otherPlan } as any, { rule: null, match: { format: "csv", columns: cd }, plan: otherPlan } as any]
    s14["unnamed groups are matched to null rows in order"] = {
        two: GroupWholeRun({ ...unnamedFiles, tables: unnamedTables, rules: null, existing: new Set(), zipFilename: "codes.zip",
            targets: { schema: "golden_s", if_exists: "replace", tables: [{ series: null, table: "u_first" }, { series: null, table: "u_second" }] } }).tables.map(t => `${t.table}${t.created ? "(new)" : ""}`),
        one: GroupWholeRun({ ...unnamedFiles, tables: unnamedTables, rules: null, existing: new Set(), zipFilename: "codes.zip",
            targets: { schema: "golden_s", if_exists: "replace", tables: [{ series: null, table: "u_first" }] } }).tables.map(t => `${t.table}${t.created ? "(new)" : ""}`),
        "two null rows are allowed": ImportScheduleTargetsSchema.safeParse({ schema: "golden_s", if_exists: "replace", tables: [{ series: null, table: "u_first" }, { series: null, table: "u_second" }] }).success,
    }
    await call("imports", "delete_schedules", WRITER_USER, [wholeSchedule])
    result["14 whole-run schedules"] = s14
} finally {
    SetNotifyTransport(null)
    SetMailTransport(null)
    await CloseIngestQueue()
    await admin.query(CLEANUP_SQL).catch(() => undefined)
    await admin.end()
    await Close()
    server.close()
}

compareGolden(GOLDEN_PATH, result)
process.exit(0)
