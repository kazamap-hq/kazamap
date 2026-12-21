// Golden test for local error records.
//
// - Endpoint settings: POST is for signed-in users (API keys get 403); GET and DELETE are admin
// - Screen records (POST /error_reports): the same fingerprint and version is one row (only the count and the last user advance; the contents stay the first ones); a different version is another row;
//   source is fixed to webui; comment and install are not kept; a server_stack sent by the screen is dropped; the wrong shape is 400
// - Token (send_token): with the user's own token, the api's 5xx stack is added to server_stack; another user's token or a token of the wrong shape adds nothing
// - Adding counts in bulk (POST /error_reports/:uid/count): with the user's own token it advances by n; another user's token, another record, or no token is 404; a wrong shape of n is 400
// - env: only the browser and OS come from the screen; PG, PostGIS, authentication and mode are filled in by the api (screen values are overwritten; the golden DB's version appears as is)
// - Server records (RecordServerError): DB errors caused by user SQL or data (23505, 42P01, P0001, 57014) are not recorded;
//   kazamap bugs (TypeError, XX000) are recorded; only contents that went through redaction remain
// - router 5xx: the response gets a report (uid, can_send, send_token); user SQL errors do not; it is recorded even when not signed in (no token is attached)
// - Admin list, contents, delete (audit log), and deletion by retention period (error_report.retention_days)
// - Import failures (POST /error_reports with import_uid): only the user's own failed imports (other users get 403; admin can do others'; 409 if not failed; 404 if missing),
//   one row per import (the same reason and format still gives another row for another import); the contents are built by the api from imports (column names, values, file names and table names do not remain;
//   the scenario is custom; SQLSTATE); the origin URL and the unredacted message are included only with with_origin and with_raw_message in preview and send (they go into the mark = 409 if different)
// - uids, fingerprints and times are not printed (whether rows are the same is seen by name). Frames are only fn@file (line numbers change whenever this file is edited)
//
//   cd api && npx tsx test/golden/error_reports.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the error_reports table from migrate, run npm run golden:bootstrap) and Redis (GOLDEN_REDIS_URL)

import "ansuko/plugins/prototype"
import { execFileSync } from "node:child_process"
import { constants, generateKeyPairSync, privateDecrypt } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { createServer as createHttpsServer } from "node:https"
import { tmpdir } from "node:os"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { captureAuditLogs, compareGolden, resetSql, RunService, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "error_reports.golden.json")
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")

const A_UID = "GOLD-ERRR-USER-0001"
const B_UID = "GOLD-ERRR-USER-0002"
const ADMIN_UID = "GOLD-ERRR-ADMN-0001"

delete process.env.KAZAMAP_BUILD_ID
setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_errr:"

const { Services } = await import("@src/service/index")
const { default: AppRouter } = await import("@src/router")
const { Close, WrapQueryError } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { Reload } = await import("kazamap-shared/helpers/config")
const { CleanupErrorReports, ErrorReportInstallId, ErrorReportRefOf, ErrorReportRetentionDays, RecordServerError } = await import("@src/manager/error_report")
const { CheckErrorReportConfig } = await import("@src/manager/setup/error_report")
const { RedactImportMessage } = await import("@src/manager/error_report_import")
const { ErrorReportEnvelopeOf, ErrorReportKeyIdOf, OpenErrorReport, ParseErrorReportPublicKey } = await import("kazamap-shared/helpers/error_seal")

type Caller = Record<string, unknown>
const A_USER: Caller = { isApi: false, role: "user", uid: A_UID }
const A_KEY: Caller = { isApi: true, role: "user", uid: A_UID, apiKeyUid: "GOLD-ERRR-APIK-0001" }
const B_USER: Caller = { isApi: false, role: "user", uid: B_UID }
const ADMIN_USER: Caller = { isApi: false, role: "admin", uid: ADMIN_UID }

const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))
    Reload("app")
}

/** Replaces record uids with names in order of appearance (R1, R2, ...) (only to see whether rows are the same) */
const names = new Map<string, string>()
const nameOf = (uid: unknown) => {
    if (typeof uid !== "string") { return uid ?? null }
    if (!names.has(uid)) { names.set(uid, `R${names.size + 1}`) }
    return names.get(uid)!
}
/** The response's report and ErrorReportRef (the token only as present or absent) */
const refOf = (ref: any) => ref ? { uid: nameOf(ref.uid), can_send: ref.can_send, send_token: typeof ref.send_token === "string" ? "<token>" : null } : null
const frames = (fs: any[] | undefined) => fs?.map(f => `${f.fn ?? "?"}@${f.file}`)
/** The contents (frames only as fn@file) */
const payloadOf = (p: any) => p && { ...p, stack: frames(p.stack), ...(p.server_stack ? { server_stack: frames(p.server_stack) } : {}) }

const out = (res: { statusCode?: number, body?: any }) => res.statusCode && res.statusCode !== 200
    ? { status: res.statusCode, ...(res.body?.reason ? { reason: res.body.reason } : {}) }
    : { status: 200, row: res.body?.rows?.[0] }

const post = async (user: Caller | undefined, data: unknown, routePath: string[] = []) => {
    const r = out(await RunService(Services.error_reports.post_index, { path: routePath, data, queryString: {} }, { userInfo: { user } }))
    return "row" in r ? { status: 200, ref: refOf(r.row) } : r
}
const postRaw = (user: Caller | undefined, data: unknown) =>
    RunService(Services.error_reports.post_index, { path: [], data, queryString: {} }, { userInfo: { user } })
const get = (routePath: string[], queryString: Record<string, string> = {}) =>
    RunService(Services.error_reports.get_index, { path: routePath, queryString }, { userInfo: { user: ADMIN_USER } })
const del = async (routePath: string[]) =>
    out(await RunService(Services.error_reports.delete_index, { path: routePath, queryString: {} }, { userInfo: { user: ADMIN_USER } }))

/** Goes through the router (calls the services with no role re-read; waits until the response ends) */
const route = (urlPath: string, user?: Caller) => new Promise<{ status: number, body: any }>(resolve => {
    let status = 200
    let sent: unknown
    const res: any = {
        status: (s: number) => { status = s; return res },
        json: (b: unknown) => { resolve({ status, body: b }); return res },
        send: (b: unknown) => { sent = b; return res },
        end: () => { resolve({ status, body: sent }); return res },
        headersSent: false,
        writableEnded: false,
    }
    const req: any = { method: "GET", path: urlPath, url: urlPath, query: {}, headers: {}, body: {}, userInfo: user ? { user } : undefined }
    void AppRouter(req, res)
})

/** The contents the screen builds (the shape after the web UI's preparation) */
const webuiPayload = (over: Record<string, unknown> = {}) => ({
    schema: 2,
    version: { build: "0.9.0" },
    source: "webui",
    kind: "TypeError",
    message: "Cannot read properties of undefined (reading 'secret_column')",
    stack: [
        { fn: "TableGrid", file: "assets/index-3f2aB9c1.js", line: 1, col: 48211 },
        { fn: "renderWithHooks", file: "assets/index-3f2aB9c1.js", line: 1, col: 9000 },
    ],
    route: "/table/:uid",
    env: { browser: "Chrome 141", os: "macOS" },
    ...over,
})

/** The shape of pg's DatabaseError (before kazamap's Query wraps it) */
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code })

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const audit = captureAuditLogs()
const result: Record<string, unknown> = {}

/** A DB row (uid as a name; times are not printed) */
const rows = async () => (await admin.query(
    `SELECT uid, source, version, count::int AS count, last_user_uid, payload FROM ${SYSTEM_SCHEMA}.error_reports ORDER BY first_at, uid`,
)).rows.map(r => ({ ...r, uid: nameOf(r.uid), payload: payloadOf(r.payload) }))

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.error_reports, ${SYSTEM_SCHEMA}.error_report_sends`)
    await Redis.Clear()
    writeApp({})

    const optsOf = (def: unknown) => (def as [unknown, unknown])[1]
    result["00 endpoint settings"] = {
        "POST /error_reports": optsOf(Services.error_reports.post_index),
        "GET /error_reports[/:uid]": optsOf(Services.error_reports.get_index),
        "DELETE /error_reports/:uid": optsOf(Services.error_reports.delete_index),
        "default retention (days)": ErrorReportRetentionDays(),
    }

    // ---------------------------------------------------------------- Screen records
    result["01 screen records"] = {
        "A records": await post(A_USER, { payload: webuiPayload() }),
        "A again (same row; count advances)": await post(A_USER, { payload: webuiPayload() }),
        "B sends the same (same row; last user is B)": await post(B_USER, { payload: webuiPayload({ message: "same fingerprint even with different text" }) }),
        "different version (another row)": await post(A_USER, { payload: webuiPayload({ version: { build: "0.9.1" } }) }),
        "only the bundle hash differs (same row)": await post(A_USER, { payload: webuiPayload({ stack: [
            { fn: "TableGrid", file: "assets/index-Zz9yX8w7.js", line: 1, col: 1 },
            { fn: "renderWithHooks", file: "assets/index-Zz9yX8w7.js", line: 1, col: 2 },
        ] }) }),
        "source forged as api, plus comment, install, server_stack and server env (source reset to webui; comment and install not kept; server_stack dropped; env overwritten by the api)": await post(A_USER, { payload: webuiPayload({
            source: "api", kind: "RangeError", comment: "This is John Smith", install: "0123456789abcdef",
            env: { browser: "Chrome 141", os: "macOS", pg: "99", postgis: "9.9", auth: "forged", mode: "strict" },
            server_stack: [{ fn: "Forged", file: "src/router.ts", line: 1, col: 1 }],
        }) }),
    }
    result["02 wrong shapes"] = {
        "no payload": await post(A_USER, {}),
        "payload is an array": await post(A_USER, { payload: [] }),
        "payload is a string": await post(A_USER, { payload: "boom" }),
        "no version": await post(A_USER, { payload: webuiPayload({ version: {} }) }),
        "wrong shape of version": await post(A_USER, { payload: webuiPayload({ version: { build: "../../etc" } }) }),
        "sub path": await post(A_USER, { payload: webuiPayload() }, ["X"]),
        "not signed in (401 before the router; this is the case where it is called anyway)": await post(undefined, { payload: webuiPayload() }),
    }
    result["03 DB rows (screen records)"] = await rows()

    // ---------------------------------------------------------------- Server records
    const boom = () => { throw new TypeError("Cannot read properties of null (reading 'x') at /Users/alice/secret/a.ts password=hunter2") }
    const thrown = (() => { try { boom() } catch (e) { return e } })()
    const s1 = await RecordServerError("api", thrown, A_UID)
    const s1again = await RecordServerError("api", thrown, B_UID)
    result["04 server records"] = {
        "TypeError (recorded)": nameOf(s1),
        "the same exception again (same row)": nameOf(s1again),
        "XX000 (a kazamap bug; recorded)": nameOf(await RecordServerError("api", WrapQueryError(pgError("XX000", "internal error")), A_UID)),
        "error carrying a kazamap code": nameOf(await RecordServerError("worker", new Error(JSON.stringify({ position: "IMPORTS", reason: "plan_broken" })), null)),
        "23505 (unique violation; not recorded)": nameOf(await RecordServerError("api", WrapQueryError(pgError("23505", `duplicate key value violates unique constraint "a_pkey" Key (name)=(John Smith)`)), A_UID)),
        "42P01 (missing table; not recorded)": nameOf(await RecordServerError("api", WrapQueryError(pgError("42P01", `relation "secret_table" does not exist`)), A_UID)),
        "P0001 (RAISE in a user's function; not recorded)": nameOf(await RecordServerError("worker", pgError("P0001", "user raised"), null)),
        "57014 (canceled / timeout; not recorded)": nameOf(await RecordServerError("api", WrapQueryError(pgError("57014", "canceling statement due to statement timeout")), A_UID)),
    }
    const brief = async (uid: string | null) => {
        const p = uid ? (await admin.query(`SELECT payload FROM ${SYSTEM_SCHEMA}.error_reports WHERE uid = $1`, [uid])).rows[0]?.payload : null
        return p ? { kind: p.kind, code: p.code ?? null, message: p.message ?? null, stack: frames(p.stack) } : null
    }
    result["04b kind and code of server records"] = {
        "XX000": await brief(Object.entries(Object.fromEntries(names)).find(([, n]) => n === "R5")?.[0] ?? null),
        "error carrying a code": await brief(Object.entries(Object.fromEntries(names)).find(([, n]) => n === "R6")?.[0] ?? null),
    }
    const serverRow = (await admin.query(`SELECT payload, count::int AS count, last_user_uid FROM ${SYSTEM_SCHEMA}.error_reports WHERE uid = $1`, [s1])).rows[0]
    result["05 contents of a server record (after redaction)"] = {
        count: serverRow.count,
        last_user_uid: serverRow.last_user_uid,
        payload: payloadOf(serverRow.payload),
        "original values do not remain": !/alice|secret|hunter2/.test(JSON.stringify(serverRow.payload)),
    }

    // ---------------------------------------------------------------- Token
    const aRef = await ErrorReportRefOf(s1!, A_UID)
    const forBRef = await ErrorReportRefOf(s1!, B_UID)
    const withToken = async (user: Caller, token: unknown, kind: string) => {
        const r = await postRaw(user, { payload: webuiPayload({ kind }), server_send_token: token })
        const uid = r.body?.rows?.[0]?.uid
        const row = uid ? (await admin.query(`SELECT payload FROM ${SYSTEM_SCHEMA}.error_reports WHERE uid = $1`, [uid])).rows[0] : null
        return { status: r.statusCode ?? 200, server_stack: frames(row?.payload?.server_stack) ?? null }
    }
    result["06 token"] = {
        "response shape (signed-in user)": refOf(aRef),
        "response shape (not signed in = no token)": refOf(await ErrorReportRefOf(s1!, null)),
        "A sends with A's token (server_stack is added)": await withToken(A_USER, aRef.send_token, "SyntaxError"),
        "B sends with A's token (not added)": await withToken(B_USER, aRef.send_token, "EvalError"),
        "B sends with B's token (added)": await withToken(B_USER, forBRef.send_token, "URIError"),
        "token of the wrong shape (not added)": await withToken(A_USER, "x".repeat(64), "AggregateError"),
        "token is a number (not added)": await withToken(A_USER, 1, "ReferenceError"),
        "POST with an API key (the router makes it 403; endpoint setting)": (optsOf(Services.error_reports.post_index) as any).denyApiKey === true && A_KEY.isApi,
    }

    // ---------------------------------------------------------------- Adding counts in bulk
    const counted = (await postRaw(A_USER, { payload: webuiPayload({ kind: "SyntaxError", stack: [{ fn: "CountProbe", file: "assets/index-3f2aB9c1.js", line: 1, col: 1 }] }) })).body?.rows?.[0]
    const countOf = async (uid: string) => (await admin.query(`SELECT count::int AS count, last_user_uid FROM ${SYSTEM_SCHEMA}.error_reports WHERE uid = $1`, [uid])).rows[0]
    const addCount = async (user: Caller | undefined, uid: string, data: unknown) => {
        const r = out(await RunService(Services.error_reports.post_index, { path: [uid, "count"], data, queryString: {} }, { userInfo: { user } }))
        return "row" in r ? { status: 200 } : r
    }
    const token = counted.send_token
    result["06b add counts in bulk"] = {
        "right after recording": await countOf(counted.uid),
        "add 3 with A's token": await addCount(A_USER, counted.uid, { n: 3, send_token: token }),
        "after adding (4; last user is A)": await countOf(counted.uid),
        "B with A's token (404)": await addCount(B_USER, counted.uid, { n: 1, send_token: token }),
        "no token (404)": await addCount(A_USER, counted.uid, { n: 1 }),
        "A's token on another record (404)": await addCount(A_USER, s1!, { n: 1, send_token: token }),
        "n is 0 (400)": await addCount(A_USER, counted.uid, { n: 0, send_token: token }),
        "n is negative (400)": await addCount(A_USER, counted.uid, { n: -1, send_token: token }),
        "n is a fraction (400)": await addCount(A_USER, counted.uid, { n: 1.5, send_token: token }),
        "n is a string (400)": await addCount(A_USER, counted.uid, { n: "3", send_token: token }),
        "not the shape of a uid (404)": await addCount(A_USER, "x", { n: 1, send_token: token }),
        "sub path other than count (404)": (o => "row" in o ? 200 : o)(out(await RunService(Services.error_reports.post_index, { path: [counted.uid, "other"], data: { n: 1, send_token: token }, queryString: {} }, { userInfo: { user: A_USER } }))),
        "not signed in (401)": await addCount(undefined, counted.uid, { n: 1, send_token: token }),
        "unchanged (4)": await countOf(counted.uid),
    }

    // ---------------------------------------------------------------- router 5xx
    const goldenThrow = (e: unknown) => [async () => { throw e }, { role: "user", disableCheckRole: true, allowGuest: true }]
    ;(Services as any).golden_throw = {
        get_type: goldenThrow(new TypeError("router boom")),
        get_db: goldenThrow(WrapQueryError(pgError("XX000", "internal"))),
        get_usersql: goldenThrow(WrapQueryError(pgError("22P02", `invalid input syntax for type integer: "Smith"`))),
        get_json: goldenThrow(new Error(JSON.stringify({ result: false, position: "GOLDEN", reason: "broken" }))),
        // A raw pg error that was not translated (such as a pool connect failure). Its contents (severity, file, routine, detail) must not appear in the response (found in an end-to-end run after a key was lost)
        get_rawpg: goldenThrow(Object.assign(new Error(`password authentication failed for user "kazamap"`), { severity: "FATAL", code: "28P01", file: "auth.c", line: "323", routine: "auth_failed" })),
        get_rawusersql: goldenThrow(Object.assign(new Error(`invalid input syntax for type integer: "Smith"`), { severity: "ERROR", code: "22P02", file: "numutils.c", routine: "pg_strtoint32_safe", detail: "secret_table" })),
    }
    const via = async (p: string, user?: Caller) => {
        const r = await route(p, user)
        return { status: r.status, body: { ...r.body, ...(r.body?.report ? { report: refOf(r.body.report) } : {}) } }
    }
    result["07 router 5xx"] = {
        "TypeError (report is attached)": await via("/golden_throw/type", A_USER),
        "the same exception again (same report number)": await via("/golden_throw/type", B_USER),
        "DB XX000 (report added to position, reason and code)": await via("/golden_throw/db", A_USER),
        "user SQL error 22P02 (no report)": await via("/golden_throw/usersql", A_USER),
        "JSON error (report added to the body)": await via("/golden_throw/json", A_USER),
        "not signed in (recorded; no token attached)": await via("/golden_throw/json"),
        "raw pg error 28P01 (contents not returned; report attached)": await via("/golden_throw/rawpg", A_USER),
        "raw pg user SQL error 22P02 (not recorded; contents not returned)": await via("/golden_throw/rawusersql", A_USER),
    }
    delete (Services as any).golden_throw

    // ---------------------------------------------------------------- Admin
    const list = await get([])
    const first = list.body?.rows?.[0]
    result["08 admin list and contents"] = {
        "list count": list.body?.rows?.length,
        "fields of one list row": first ? Object.keys(first).sort() : null,
        "limit=2": (await get([], { limit: "2" })).body?.rows?.length,
        "first of limit=2 offset=1 is the 2nd of the list": (await get([], { limit: "2", offset: "1" })).body?.rows?.[0]?.uid === list.body?.rows?.[1]?.uid,
        "limit is not a number (default)": (await get([], { limit: "x" })).body?.rows?.length,
        "contents": (r => r.body?.rows?.[0] ? { uid: nameOf(r.body.rows[0].uid), kind: r.body.rows[0].kind, code: r.body.rows[0].code, count: r.body.rows[0].count, payload: payloadOf(r.body.rows[0].payload) } : r.statusCode)(await get([s1!])),
        "missing uid": (await get(["GOLD-ERRR-MISS-0001"])).statusCode,
        "not the shape of a uid": (await get(["x"])).statusCode,
        "sub path": (await get([s1!, "x"])).statusCode,
    }
    audit.take()
    result["09 delete"] = {
        "delete": await del([s1!]),
        "again (404)": await del([s1!]),
        "not the shape of a uid": await del(["x"]),
        "audit log": audit.take(),
    }

    // ---------------------------------------------------------------- Retention
    const all = (await admin.query(`SELECT uid FROM ${SYSTEM_SCHEMA}.error_reports ORDER BY first_at, uid`)).rows.map(r => r.uid)
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.error_reports SET last_at = now() - interval '91 days' WHERE uid = $1`, [all[0]])
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.error_reports SET last_at = now() - interval '89 days' WHERE uid = $1`, [all[1]])
    await admin.query(`UPDATE ${SYSTEM_SCHEMA}.error_reports SET last_at = now() - interval '10 days' WHERE uid = $1`, [all[2]])
    const before = all.length
    const removedDefault = await CleanupErrorReports()
    writeApp({ error_report: { retention_days: 5 } })
    const days5 = ErrorReportRetentionDays()
    const removed5 = await CleanupErrorReports()
    writeApp({ error_report: { retention_days: "x" } })
    result["10 retention"] = {
        "number removed with the default (90 days)": removedDefault,
        "retention_days: 5": days5,
        "number removed with 5 days": removed5,
        "remaining": Number((await admin.query(`SELECT count(*) FROM ${SYSTEM_SCHEMA}.error_reports`)).rows[0].count) === before - removedDefault - removed5,
        "wrong shape of retention_days (default)": ErrorReportRetentionDays(),
    }

    // ---------------------------------------------------------------- Sending
    // Stands in for the receiving endpoint: self-signed https (added to the default CAs only within this test). Remembers the received body and changes the response by mode
    const certDir = mkdtempSync(path.join(tmpdir(), "kz-golden-errrep-"))
    execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", path.join(certDir, "k.pem"),
        "-out", path.join(certDir, "c.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore" })
    const cert = readFileSync(path.join(certDir, "c.pem"), "utf8")
    setDefaultCACertificates([...getCACertificates("default"), cert])
    let mode: "ok" | "500" | "bad_receipt" | "not_json" = "ok"
    const received: any[] = []
    const receiver = createHttpsServer({ cert, key: readFileSync(path.join(certDir, "k.pem"), "utf8") }, (req, res) => {
        let body = ""
        req.on("data", c => { body += c })
        req.on("end", () => {
            received.push({ method: req.method, path: req.url, type: req.headers["content-type"], body: JSON.parse(body) })
            if (mode === "500") { res.statusCode = 500; return res.end(JSON.stringify({ receipt: "SHOULD-NOT-BE-USED", message: "Smith secret" })) }
            if (mode === "not_json") { return res.end("<html>ok</html>") }
            res.setHeader("Content-Type", "application/json")
            res.end(JSON.stringify(mode === "bad_receipt" ? { receipt: "has space <script>" } : { receipt: `RCPT-${String(received.length).padStart(4, "0")}`, fixed_in: null, extra: "ignored" }))
        })
    })
    await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve))
    const endpoint = `https://127.0.0.1:${(receiver.address() as { port: number }).port}/v1/reports`
    const sendRoute = async (user: Caller | undefined, uid: string, action: "preview" | "send", data: unknown) => {
        const r = await RunService(Services.error_reports.post_index, { path: [uid, action], data, queryString: {} }, { userInfo: { user } })
        return r.statusCode && r.statusCode !== 200 ? { status: r.statusCode, reason: (r as any).body?.reason ?? null } : (r as any).body?.rows?.[0] ?? (r as any).body
    }
    const installOf = (p: any) => typeof p?.install === "string" && /^[0-9a-f]{16}$/.test(p.install) ? "<install>" : p?.install
    const shown = (r: any) => r?.payload ? { payload: { ...payloadOf(r.payload), install: installOf(r.payload) }, preview_token: /^[0-9a-f]{76}$/.test(r.preview_token) ? "<token>" : r.preview_token } : r
    // Send history (not overwritten; failed sends are kept too). Oldest first
    const sendRows = async (uid: string) => (await admin.query(
        `SELECT sent_by, ok, receipt, reason, why FROM ${SYSTEM_SCHEMA}.error_report_sends WHERE report_uid = $1 ORDER BY sent_at, uid`, [uid],
    )).rows
    const sendSummaryOf = (r: any) => r && { sent_count: r.sent_count, last_send: r.last_send && { ...r.last_send, sent_at: typeof r.last_send.sent_at === "string" ? "<at>" : r.last_send.sent_at } }

    writeApp({})
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.install_secrets`)
    const offRef = (await postRaw(A_USER, { payload: webuiPayload({ kind: "OffError" }) })).body?.rows?.[0]
    // errorReportSend in GET /auth/me (whether the screen's button for a failed import says "send to the developers" or "report")
    const meSendFlag = async () => ((await RunService(Services.auth.get_me, { path: [], queryString: {} }, { userInfo: { user: A_USER } })).body as any)?.rows?.[0]?.errorReportSend ?? null
    result["11 send: off"] = {
        "errorReportSend in /auth/me (absent when off)": await meSendFlag(),
        "record response (can_send is false)": refOf(offRef),
        "preview (403)": await sendRoute(A_USER, offRef.uid, "preview", { send_token: offRef.send_token }),
        "send (403)": await sendRoute(A_USER, offRef.uid, "send", { send_token: offRef.send_token, preview_token: "0".repeat(76) }),
        "even admin cannot preview (403)": await sendRoute(ADMIN_USER, offRef.uid, "preview", {}),
        "number received by the receiver": received.length,
    }

    writeApp({ error_report: { send: "users", endpoint } })
    const ref = (await postRaw(A_USER, { payload: webuiPayload({ kind: "SendError", message: "Cannot read properties of null" }) })).body?.rows?.[0]
    const comment = "It crashed when I opened the table. Smith"
    const preview = await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, comment })
    const longComment = "a".repeat(501)
    result["12 send: preview"] = {
        "errorReportSend in /auth/me (true when users)": await meSendFlag(),
        "record response (can_send is true)": refOf(ref),
        "A previews with the token (the exact contents to send; comment and install ID are added; the record itself is unchanged)": shown(preview),
        "no comment": shown(await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token })),
        "control characters in the comment are dropped": (await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, comment: "a\u0000b\u001bc" }))?.payload?.comment,
        "comment of 501 characters (400)": await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, comment: longComment }),
        "comment of 500 characters (accepted)": (await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, comment: longComment.slice(1) }))?.payload?.comment?.length,
        "comment is not a string (400)": await sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, comment: 1 }),
        "B with A's token (404)": await sendRoute(B_USER, ref.uid, "preview", { send_token: ref.send_token }),
        "A without a token (404)": await sendRoute(A_USER, ref.uid, "preview", {}),
        "A's token on another record (404)": await sendRoute(A_USER, offRef.uid, "preview", { send_token: ref.send_token }),
        "admin can preview without a token": !!(await sendRoute(ADMIN_USER, ref.uid, "preview", {}))?.preview_token,
        "admin on a missing record (404)": await sendRoute(ADMIN_USER, "GOLD-ERRR-MISS-0001", "preview", {}),
        "not signed in (401)": await sendRoute(undefined, ref.uid, "preview", {}),
        "number received by the receiver (preview does not send)": received.length,
        "the record itself has no comment or install ID": (p => ({ comment: p.comment ?? null, install: p.install ?? null }))((await admin.query(`SELECT payload FROM ${SYSTEM_SCHEMA}.error_reports WHERE uid = $1`, [ref.uid])).rows[0].payload),
    }

    audit.take()
    const previewToken = preview.preview_token as string
    const realNow = Date.now
    const expired = await (async () => {
        Date.now = () => realNow() + 11 * 60 * 1000
        try { return await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment, preview_token: previewToken }) } finally { Date.now = realNow }
    })()
    result["13 send: verification"] = {
        "comment changed (409)": await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment: comment + ".", preview_token: previewToken }),
        "preview token rewritten (409)": await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment, preview_token: (previewToken[0] === "0" ? "1" : "0") + previewToken.slice(1) }),
        "no preview token (409)": await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment }),
        "preview token of another record (409)": await sendRoute(ADMIN_USER, offRef.uid, "send", { comment, preview_token: previewToken }),
        "past 10 minutes (409)": expired,
        "B with A's token (404)": await sendRoute(B_USER, ref.uid, "send", { send_token: ref.send_token, comment, preview_token: previewToken }),
        "number received by the receiver": received.length,
        "audit log (only the fact that it could not be sent)": audit.take(),
    }

    process.env.HTTPS_PROXY = "http://127.0.0.1:9"
    delete process.env.NO_PROXY
    const viaProxy = await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment, preview_token: previewToken })
    process.env.NO_PROXY = "127.0.0.1"
    const sent = await sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, comment, preview_token: previewToken })
    delete process.env.HTTPS_PROXY
    delete process.env.NO_PROXY
    const delivered = received.at(-1)
    result["14 send: sent"] = {
        "goes through HTTPS_PROXY (an unreachable proxy) (502)": viaProxy,
        "direct with NO_PROXY (receipt)": sent,
        "what the receiver got": delivered && { method: delivered.method, path: delivered.path, type: delivered.type, body: { ...payloadOf(delivered.body), install: installOf(delivered.body) } },
        "same as what was shown": JSON.stringify(delivered?.body) === JSON.stringify(preview.payload),
        "send history (the HTTPS_PROXY failure and the one that was sent)": await sendRows(ref.uid),
        "audit log": audit.take(),
        "the token is gone (cannot add counts = 404)": await post(A_USER, { n: 1, send_token: ref.send_token }, [ref.uid, "count"]),
    }

    const adminPreview = await sendRoute(ADMIN_USER, offRef.uid, "preview", {})
    const failures: Record<string, unknown> = {}
    for (const m of ["500", "bad_receipt", "not_json"] as const) {
        mode = m
        failures[`receiver is ${m} (502)`] = await sendRoute(ADMIN_USER, offRef.uid, "send", { preview_token: adminPreview.preview_token })
    }
    mode = "ok"
    writeApp({ error_report: { send: "users", endpoint: "https://127.0.0.1:1/v1/reports" } })
    failures["unreachable (502)"] = await sendRoute(ADMIN_USER, offRef.uid, "send", { preview_token: adminPreview.preview_token })
    writeApp({ error_report: { send: "users", endpoint: "http://127.0.0.1/v1/reports" } })
    failures["http written by hand in YAML (502; not sent)"] = await sendRoute(ADMIN_USER, offRef.uid, "send", { preview_token: adminPreview.preview_token })
    writeApp({ error_report: { send: "users", endpoint } })
    result["15 send: not sent"] = {
        ...failures,
        "send history (5 failures; the receiver's text is not kept)": await sendRows(offRef.uid),
        "audit log (reason only; the receiver's text is not shown)": audit.take(),
        "admin can send without a token": await sendRoute(ADMIN_USER, offRef.uid, "send", { preview_token: adminPreview.preview_token }),
        "admin can send again (not overwritten)": await sendRoute(ADMIN_USER, offRef.uid, "send", { preview_token: adminPreview.preview_token }),
        "send history (the 2 successes are added)": await sendRows(offRef.uid),
        "list row (number of sends and the last one)": sendSummaryOf(((await get([], { limit: "200" })).body?.rows ?? []).find((r: any) => r.uid === offRef.uid)),
        "contents (can_send; history count, newest first)": (d => d && { can_send: d.can_send, sends: d.sends?.map((s: any) => s.ok ? s.receipt : `${s.reason}:${s.why ?? "-"}`) })((await get([offRef.uid])).body?.rows?.[0]),
        "deleting also deletes the history": await (async () => {
            await del([ref.uid])
            return (await sendRows(ref.uid)).length
        })(),
    }
    audit.take()

    const june = await ErrorReportInstallId(new Date("2026-06-15T00:00:00Z"))
    result["16 install ID and config check"] = {
        "16 hex characters": /^[0-9a-f]{16}$/.test(june),
        "same within a month": june === await ErrorReportInstallId(new Date("2026-06-30T23:59:59Z")),
        "different when the month changes": june !== await ErrorReportInstallId(new Date("2026-07-01T00:00:00Z")),
        "different when the secret is regenerated": await (async () => {
            await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.install_secrets`)
            return june !== await ErrorReportInstallId(new Date("2026-06-15T00:00:00Z"))
        })(),
        "check: empty": await CheckErrorReportConfig({}, {}),
        "check: off": await CheckErrorReportConfig({ send: "off" }, {}),
        "check: users and https": await CheckErrorReportConfig({ send: "users", endpoint: "https://example.com/r" }, {}),
        "check: send is all": await CheckErrorReportConfig({ send: "all" }, {}),
        "check: http": await CheckErrorReportConfig({ send: "users", endpoint: "http://example.com/r" }, {}),
        "check: https with credentials": await CheckErrorReportConfig({ send: "users", endpoint: "https://u:p@example.com/r" }, {}),
        "check: not a URL": await CheckErrorReportConfig({ send: "users", endpoint: "report.kazamap.com" }, {}),
        "check: retention_days is 0": await CheckErrorReportConfig({ retention_days: 0 }, {}),
    }

    // ---------------------------------------------------------------- Wrapping and sending
    const rsa = (bits: number) => generateKeyPairSync("rsa", { modulusLength: bits, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } })
    const sealKey = rsa(3072)
    const kid = ErrorReportKeyIdOf(ParseErrorReportPublicKey(sealKey.publicKey)!)
    const openWith = (pem: string) => async (k: string, encKey: Buffer) => {
        if (k !== kid) { throw new Error("unknown_kid") }
        return privateDecrypt({ key: pem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, encKey)
    }
    writeApp({ error_report: { send: "users", endpoint, public_key: sealKey.publicKey } })
    const sealedRef = (await postRaw(A_USER, { payload: webuiPayload({ kind: "SealError", message: "Cannot read properties of undefined" }) })).body?.rows?.[0]
    const sealedPreview = await sendRoute(ADMIN_USER, sealedRef.uid, "preview", {})
    const beforeSealed = received.length
    const sealedSent = await sendRoute(ADMIN_USER, sealedRef.uid, "send", { preview_token: sealedPreview.preview_token })
    const envelope = received.at(-1)?.body
    const opened = await OpenErrorReport(envelope, openWith(sealKey.privateKey)).catch(e => `error:${(e as Error).message}`)
    const sendCase = async (app: Record<string, unknown>) => {
        writeApp({ error_report: app })
        const before = received.length
        const p = await sendRoute(ADMIN_USER, sealedRef.uid, "preview", {})
        return { result: await sendRoute(ADMIN_USER, sealedRef.uid, "send", { preview_token: p.preview_token }), "number received by the receiver": received.length - before }
    }
    result["17 send: sealing"] = {
        "with public_key: sent": sealedSent?.receipt ? "<receipt>" : sealedSent,
        "number received by the receiver": received.length - beforeSealed,
        "the receiver got only the envelope fields": envelope && Object.keys(envelope),
        "envelope shape": !!ErrorReportEnvelopeOf(envelope),
        "the envelope kid is the public key id": envelope?.kid === kid,
        "no plaintext in the envelope (schema, install, text)": !/schema|install|Cannot read|SealError/.test(JSON.stringify(envelope)),
        "opened, it is the same as what was shown": opened === JSON.stringify(sealedPreview.payload),
        "without public_key: plaintext as before": await (async () => {
            const r = await sendCase({ send: "users", endpoint })
            const body = received.at(-1)?.body
            return { ...r, "plaintext schema": body?.schema ?? null, "not an envelope": !ErrorReportEnvelopeOf(body) }
        })(),
        "public_key is RSA 2048 (written by hand in YAML; not sent)": await sendCase({ send: "users", endpoint, public_key: rsa(2048).publicKey }),
        "public_key is garbage (not sent)": await sendCase({ send: "users", endpoint, public_key: "-----BEGIN PUBLIC KEY-----\nxx\n-----END PUBLIC KEY-----" }),
        "default endpoint with no key yet (not sent = no_public_key)": await sendCase({ send: "users" }),
        "public_key written for the default endpoint is not used (not sent)": await sendCase({ send: "users", public_key: sealKey.publicKey }),
        "send history (failures are kept too)": (await sendRows(sealedRef.uid)).map((r: any) => r.ok ? "ok" : `${r.reason}:${r.why ?? "-"}`),
        "check: public_key is RSA 3072": await CheckErrorReportConfig({ send: "users", endpoint, public_key: sealKey.publicKey }, {}),
        "check: public_key is RSA 2048": await CheckErrorReportConfig({ send: "users", endpoint, public_key: rsa(2048).publicKey }, {}),
        "check: private key as public_key": await CheckErrorReportConfig({ send: "users", endpoint, public_key: sealKey.privateKey }, {}),
        "check: public_key is empty": await CheckErrorReportConfig({ send: "users", endpoint, public_key: "" }, {}),
    }
    audit.take()
    writeApp({ error_report: { send: "users", endpoint } })

    // ---------------------------------------------------------------- Import failures
    // Insert imports rows directly (the worker is not run). Uids are GOLD-ERRR-IMPT-... (removed in finally)
    const IMPT = (n: number) => `GOLD-ERRR-IMPT-${String(n).padStart(4, "0")}`
    const tablePlan = (over: Record<string, unknown> = {}) => ({
        version: 1, kind: "table", format: "csv",
        source: { type: "upload", filename: "population_2024.csv" },
        target: { schema: "golden_i", table: "jumin", if_exists: "error", create_schema: false },
        table_mode: "plain",
        columns: [
            { source: "population_total", name: "population", type: "integer", include: true, normalize: [] },
            { source: "city_name", name: "name", type: null, include: true, normalize: [] },
            { source: "remarks", name: "note", type: "text", include: false, normalize: [] },
        ],
        geometry: { type: "xy", x: "lon", y: "lat", srid: 4326, column: "geom", transform_srid: null },
        ...over,
    })
    const imports: { uid: string, user: string, status: string, plan: unknown, error: unknown }[] = [
        // 1 A: a CSV upload. The value format when writing to PG (column names, values and table names appear in the message; SQLSTATE 22P02)
        { uid: IMPT(1), user: A_UID, status: "failed", plan: tablePlan(), error: {
            reason: "invalid_value", sqlstate: "22P02",
            message: "Conversion Error: Could not convert string '1,234,567' to INT32 when casting from source column population_total (COPY jumin, line 3, column population: \"1,234,567\")",
        } },
        // 2 A: a signed-URL Shapefile (multiple inputs, dissolve, lookups, split, transform). It could not be read
        { uid: IMPT(2), user: A_UID, status: "failed", plan: tablePlan({
            format: "shapefile",
            source: { type: "url", url: "https://nlftp.mlit.go.jp/ksj/gml/data/N03/N03-20240101_13_GML.zip?X-Amz-Signature=0123456789abcdef0123456789abcdef&X-Amz-Expires=3600#x", service: "file", entries: ["N03-24_13.shp", "N03-24_14.shp"] },
            target: { schema: "golden_i", table: "n03", if_exists: "replace", create_schema: false },
            columns: undefined,
            geometry: { type: "native", column: "geom", srid: null, transform_srid: 4326 },
            dissolve: { by: ["N03_007"] },
            lookups: [{ source: "N03_007", name: "city_name", values: { "13101": "千代田区" } }],
            split: { level: 3, max_vertices: 256, code_column: "world_mesh", part_column: "src_no" },
            transform: "SELECT * FROM source WHERE N03_001 = '東京都'",
        }), error: { reason: "read_failed", message: "IO Error: Could not open GDAL dataset /tmp/kazamap-ingest/GOLD-ERRR-IMPT-0002/N03-20240101_13_GML.zip: not recognized as a supported file format" } },
        // 3 A: an internal URL (the origin is not shown even with with_origin)
        { uid: IMPT(3), user: A_UID, status: "failed", plan: tablePlan({ source: { type: "url", url: "http://fileserver.city.local/share/jumin.csv", service: "file" } }),
            error: { reason: "fetch_failed", message: "fetch failed: ENOTFOUND fileserver.city.local" } },
        // 4 A: a scenario (a pack's reader). The id and version are not sent; custom
        { uid: IMPT(4), user: A_UID, status: "failed", plan: tablePlan({
            format: "jp.fgd", source: { type: "scenario", scopes: { pref: ["13"] } }, scenario: { id: "jp.fgd_admin", version: "1.3" },
            columns: undefined, geometry: { type: "native", column: "geom", srid: 6668, transform_srid: null },
        }), error: { reason: "read_failed", message: "FG-GML-533945-AdmArea-20240101-0001.xml: unexpected element" } },
        // 5 A: a raster
        { uid: IMPT(5), user: A_UID, status: "failed", plan: { version: 1, kind: "raster", format: "geotiff", source: { type: "upload", filename: "dem_secret.tif" }, srid: 6668, resampling: "auto", cog: true },
            error: { reason: "unsupported_source", message: "dem_secret.tif: band 1 has type CFloat32" } },
        // 6 A: splitting an existing table (privileges)
        { uid: IMPT(6), user: A_UID, status: "failed", plan: {
            version: 1, kind: "split", source: { type: "table", uid: "GOLD-ERRR-TABL-0001", geometry_column: "geom" },
            target: { schema: "golden_i", table: "n03_parts", if_exists: "error", create_schema: false },
            split: { level: 2, max_vertices: 256, code_column: "world_mesh", part_column: "src_no" },
        }, error: { reason: "permission_denied", sqlstate: "42501", message: "permission denied for schema golden_i" } },
        // 7 A: succeeded; 8 A: cancelled; 9 A: running
        { uid: IMPT(7), user: A_UID, status: "succeeded", plan: tablePlan(), error: null },
        { uid: IMPT(8), user: A_UID, status: "canceled", plan: tablePlan(), error: { reason: "canceled" } },
        { uid: IMPT(9), user: A_UID, status: "running", plan: tablePlan(), error: null },
        // 10 B: the same reason and format as A's 1 (becomes another row)
        { uid: IMPT(10), user: B_UID, status: "failed", plan: tablePlan({ source: { type: "upload", filename: "customers.csv" } }),
            error: { reason: "invalid_value", sqlstate: "23505", message: "duplicate key value violates unique constraint \"customers_pkey\" (COPY customers, line 9, column id: \"C-0042\")" } },
    ]
    for (const i of imports) {
        await admin.query(
            `INSERT INTO ${SYSTEM_SCHEMA}.imports (uid, created_user_uid, status, plan, pg_role, source_name, source_size, error, started_at, finished_at)
             VALUES ($1, $2, $3, $4, 'golden_reader', 'x', 1, $5, clock_timestamp(), CASE WHEN $3 = 'running' THEN NULL ELSE clock_timestamp() END)`,
            [i.uid, i.user, i.status, JSON.stringify(i.plan), i.error === null ? null : JSON.stringify(i.error)],
        )
    }
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.imports_live`)
    const importRows = async () => (await admin.query(
        `SELECT uid, fingerprint, count::int AS count, last_user_uid, payload FROM ${SYSTEM_SCHEMA}.error_reports WHERE source = 'import' ORDER BY first_at, uid`,
    )).rows
    const beforeImport = received.length
    const csvRef = (await postRaw(A_USER, { import_uid: IMPT(1) })).body?.rows?.[0]
    const urlRef = (await postRaw(A_USER, { import_uid: IMPT(2) })).body?.rows?.[0]
    const lanRef = (await postRaw(A_USER, { import_uid: IMPT(3) })).body?.rows?.[0]
    const scenarioRef = (await postRaw(A_USER, { import_uid: IMPT(4) })).body?.rows?.[0]
    result["18 import failures: record"] = {
        "A records a CSV failure (with token)": refOf(csvRef),
        "the same import again (same row; count advances)": await post(A_USER, { import_uid: IMPT(1) }),
        "A's URL failure": refOf(urlRef),
        "A's internal URL failure": refOf(lanRef),
        "A's scenario failure": refOf(scenarioRef),
        "A's raster failure": await post(A_USER, { import_uid: IMPT(5) }),
        "A's table split failure": await post(A_USER, { import_uid: IMPT(6) }),
        "B's failure with the same reason and format (another row)": await post(B_USER, { import_uid: IMPT(10) }),
        "B on A's import (403)": await post(B_USER, { import_uid: IMPT(1) }),
        "admin can record others' imports too (same row; count advances; last_user_uid is admin)": await post(ADMIN_USER, { import_uid: IMPT(1) }),
        "succeeded import (409)": await post(A_USER, { import_uid: IMPT(7) }),
        "canceled import (409)": await post(A_USER, { import_uid: IMPT(8) }),
        "running import (409)": await post(A_USER, { import_uid: IMPT(9) }),
        "missing import (404)": await post(A_USER, { import_uid: "GOLD-ERRR-IMPT-9999" }),
        "uid of the wrong shape (404)": await post(A_USER, { import_uid: "../etc/passwd" }),
        "import_uid is not a string (400)": await post(A_USER, { import_uid: 1 }),
        "not signed in (401)": await post(undefined, { import_uid: IMPT(1) }),
        "number received by the receiver (recording does not send)": received.length - beforeImport,
        "record rows (one per import; column names, values, file names and table names do not remain in message; raw_message and origin are kept in the record)":
            (await importRows()).map(r => ({ uid: nameOf(r.uid), count: r.count, last_user_uid: r.last_user_uid, payload: payloadOf(r.payload) })),
        "fingerprints differ per import (A's CSV and B's CSV)": new Set((await importRows()).map(r => r.fingerprint)).size === (await importRows()).length,
        "redaction of names in import messages (RedactImportMessage; applied before the general redaction)": [
            "columns not in the table: pop, name (the table has: id integer, geom geometry)",
            "cannot add columns (pop): permission denied for schema sales",
            "duplicate key: 13101 (city_code)",
            "date_format: no pattern matched (column \"c\"): \"v\"",
            "invalid input syntax for type integer: \"abc\" (COPY jumin, line 3, column population: \"abc\")",
            "relation golden_i.n03 does not exist",
        ].map(m => [m, RedactImportMessage(m)]),
    }

    const importPreview = (ref: any, data: Record<string, unknown> = {}) => sendRoute(A_USER, ref.uid, "preview", { send_token: ref.send_token, ...data })
    const importBlock = (r: any) => r?.payload ? { message: r.payload.message, import: r.payload.import } : r
    const csvPlain = await importPreview(csvRef)
    const csvRaw = await importPreview(csvRef, { with_raw_message: true })
    const urlPlain = await importPreview(urlRef)
    const urlOrigin = await importPreview(urlRef, { with_origin: true })
    result["19 import failures: show"] = {
        "CSV: default (unredacted text is not included)": importBlock(csvPlain),
        "CSV: with_raw_message (text with column names and values as is)": importBlock(csvRaw),
        "CSV: the preview token changes with the choice": csvPlain.preview_token !== csvRaw.preview_token,
        "CSV: with_origin changes nothing for an import without an origin": JSON.stringify((await importPreview(csvRef, { with_origin: true })).payload) === JSON.stringify(csvPlain.payload),
        "URL: default (the origin URL is not included)": importBlock(urlPlain),
        "URL: with_origin (host and path only; the signed query is dropped)": importBlock(urlOrigin),
        "internal URL: not shown even with with_origin": importBlock(await importPreview(lanRef, { with_origin: true })),
        "scenario: id and version are not shown even with with_origin (custom)": importBlock(await importPreview(scenarioRef, { with_origin: true })),
        "with_origin is not a boolean (400)": await importPreview(csvRef, { with_origin: "yes" }),
        "with_raw_message is not a boolean (400)": await importPreview(csvRef, { with_raw_message: 1 }),
        "admin can preview without a token (default)": importBlock(await sendRoute(ADMIN_USER, csvRef.uid, "preview", {})),
        "number received by the receiver (preview does not send)": received.length - beforeImport,
    }

    audit.take()
    const importSend = (ref: any, data: Record<string, unknown>) => sendRoute(A_USER, ref.uid, "send", { send_token: ref.send_token, ...data })
    const mismatch = await importSend(csvRef, { preview_token: csvRaw.preview_token })
    const sentRaw = await importSend(csvRef, { preview_token: csvRaw.preview_token, with_raw_message: true })
    const deliveredRaw = received.at(-1)
    const sentOrigin = await importSend(urlRef, { preview_token: urlOrigin.preview_token, with_origin: true })
    const deliveredOrigin = received.at(-1)
    result["20 import failures: send"] = {
        "different from the choice shown (with_raw_message) (409)": mismatch,
        "sent with the same choice": sentRaw?.receipt ? "<receipt>" : sentRaw,
        "what the receiver got (the unredacted text as is)": deliveredRaw && { ...payloadOf(deliveredRaw.body), install: installOf(deliveredRaw.body) },
        "same as what was shown": JSON.stringify(deliveredRaw?.body) === JSON.stringify(csvRaw.payload),
        "URL: sent with with_origin": sentOrigin?.receipt ? "<receipt>" : sentOrigin,
        "origin the receiver got": deliveredOrigin?.body?.import?.origin ?? null,
        "number received by the receiver": received.length - beforeImport,
        "audit log": audit.take(),
        "list (source import; reason)": ((await get([], { limit: "200" })).body?.rows ?? [])
            .filter((r: any) => r.source === "import")
            .map((r: any) => ({ source: r.source, kind: r.kind, code: r.code, import_reason: r.import_reason, count: r.count, sent_count: r.sent_count })),
    }
    audit.take()
    await new Promise(resolve => receiver.close(resolve))
    rmSync(certDir, { recursive: true, force: true })

    compareGolden(GOLDEN_PATH, result)
} finally {
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.error_reports, ${SYSTEM_SCHEMA}.error_report_sends`).catch(() => undefined)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.install_secrets`).catch(() => undefined)
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.imports WHERE uid LIKE 'GOLD-ERRR-IMPT-%'`).catch(() => undefined)
    await admin.query(`REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.imports_live`).catch(() => undefined)
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
}
