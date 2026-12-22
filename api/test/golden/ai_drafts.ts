// Golden test for AI-made drafts (PUT/GET /ai/drafts/:uid, POST /ai/drafts/:uid/executed, gc).
//
// - Endpoint settings: callable with role user or an API key (MCP stores drafts)
// - Read authorization: only the owner can read; other users and admin get 404; a draft cannot be re-put under another user's uid (no overwrite); the executed mark is owner-only too
// - Expiry (created_at + the current ttl_days): an expired draft is 404 even before gc, can be re-put, and is removed by gc (CleanupAiDrafts); drafts within expiry stay
//   Shortening the setting also expires drafts already stored
// - Role record: the session's current role, the API key's use_role, null for users without a role
// - Readable until expiry even after the executed mark; re-putting clears the mark; body_version is not validated (old versions are readable)
// - Body shape (kind, body is an object, body_version, extra fields) and the ai.draft settings (ttl_days, max_body_bytes, CheckAiConfig)
// - List (GET /ai/drafts): own, unexpired and not run only; only the newest style draft per layer and map. Discard (DELETE): owner only, not with an API key (nor the list), takes the older style drafts for the same target along
// - Times are not in this output (expiry is checked as hours since the draft was stored)
//
//   cd api && npx tsx test/golden/ai_drafts.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL; needs the ai_drafts table from migrate, run npm run golden:bootstrap)

import "ansuko/plugins/prototype"
import { writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { captureAuditLogs, compareGolden, resetSql, RunService, SUPERUSER_URL, SYSTEM_SCHEMA, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "ai_drafts.golden.json")

const A_UID = "GOLD-AIDR-USER-0001"
const B_UID = "GOLD-AIDR-USER-0002"
const ADMIN_UID = "GOLD-AIDR-ADMN-0001"
const USERS = [A_UID, B_UID, ADMIN_UID]
const D1 = "GOLD-AIDR-DRFT-0001"
const D2 = "GOLD-AIDR-DRFT-0002"
const D3 = "GOLD-AIDR-DRFT-0003"
const D4 = "GOLD-AIDR-DRFT-0004"
const D5 = "GOLD-AIDR-DRFT-0005"
const MISSING = "GOLD-AIDR-MISS-0001"
const S1 = "GOLD-AIDR-STYL-0001"
const S2 = "GOLD-AIDR-STYL-0002"
const S3 = "GOLD-AIDR-STYL-0003"
const S4 = "GOLD-AIDR-STYL-0004"
const DRAFTS = [D1, D2, D3, D4, D5, MISSING, S1, S2, S3, S4]

setupConfig({ role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { Reload } = await import("kazamap-shared/helpers/config")
const { CleanupAiDrafts, GetAiDraftConfig } = await import("@src/manager/ai/draft")
const { CheckAiConfig } = await import("@src/manager/setup/ai")

type Caller = Record<string, unknown>
const A_USER: Caller = { isApi: false, role: "user", uid: A_UID, pgRole: "golden_aidr_r1" }
const A_KEY: Caller = { isApi: true, role: "user", uid: A_UID, apiKeyUid: "GOLD-AIDR-APIK-0001", pgRole: "golden_aidr_r2" }
const B_USER: Caller = { isApi: false, role: "user", uid: B_UID }
const ADMIN_USER: Caller = { isApi: false, role: "admin", uid: ADMIN_UID }

const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))
    Reload("app")
}

const HOUR = 60 * 60 * 1000
/** Strips times from a response's summary and draft, and rewrites expiry as hours since it was stored */
const shape = (row: any) => {
    if (!row) { return row }
    const { created_at, expires_at, executed_at, ...rest } = row
    return {
        ...rest,
        ttl_hours: Math.round((new Date(expires_at).getTime() - new Date(created_at).getTime()) / HOUR * 100) / 100,
        executed: executed_at !== null,
    }
}
const out = (res: { statusCode?: number, body?: any, headers?: Record<string, string> }) => res.statusCode && res.statusCode !== 200
    ? { status: res.statusCode, ...(res.body?.reason ? { reason: res.body.reason, detail: res.body.detail ?? null } : {}) }
    : {
        status: 200,
        ...(res.headers?.["Cache-Control"] ? { cache_control: res.headers["Cache-Control"] } : {}),
        // The envelope's result is true (do not confuse it with the draft's result). Shown only when it differs
        ...(res.body?.result !== true ? { envelope_result: res.body?.result } : {}),
        row: shape(res.body?.rows?.[0]),
    }

const put = async (user: Caller | undefined, routePath: string[], data: unknown) =>
    out(await RunService(Services.ai.put_drafts, { path: routePath, data, queryString: {} }, { userInfo: { user } }))
const get = async (user: Caller | undefined, routePath: string[]) =>
    out(await RunService(Services.ai.get_drafts, { path: routePath, queryString: {} }, { userInfo: { user } }))
const executed = async (user: Caller | undefined, routePath: string[], data: unknown) =>
    out(await RunService(Services.ai.post_drafts, { path: routePath, data, queryString: {} }, { userInfo: { user } }))

const list = async (user: Caller | undefined) => {
    const res = await RunService(Services.ai.get_drafts, { path: [], queryString: {} }, { userInfo: { user } })
    return res.statusCode && res.statusCode !== 200 ? { status: res.statusCode, ...(res.body?.reason ? { reason: res.body.reason } : {}) } : { status: 200, cache_control: res.headers?.["Cache-Control"], rows: res.body?.rows?.map(shape) }
}
const discard = async (user: Caller | undefined, routePath: string[]) =>
    (await RunService(Services.ai.delete_drafts, { path: routePath, queryString: {} }, { userInfo: { user } })).statusCode ?? 200

/** A Plan that passes the import endpoint's validation (PUT validates an import plan with ParseImportPlan) */
const PLAN = {
    version: 1, kind: "table", format: "csv",
    source: { type: "url", url: "https://example.jp/a.csv" },
    target: { schema: "public", table: "a" },
    geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const audit = captureAuditLogs()
const result: Record<string, unknown> = {}

/** A DB row (times are not shown) */
const rows = async () => (await admin.query(
    `SELECT uid, user_uid, kind, body_version, pg_role, executed_at IS NOT NULL AS executed FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE uid = ANY($1) ORDER BY uid`,
    [DRAFTS],
)).rows

try {
    await admin.query(resetSql(["golden_reader"]))
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE uid = ANY($1) OR user_uid = ANY($2)`, [DRAFTS, USERS])
    writeApp({})

    const optsOf = (def: unknown) => (def as [unknown, unknown])[1]
    result["00 endpoint settings"] = {
        "PUT /ai/drafts/:uid": optsOf(Services.ai.put_drafts),
        "GET /ai/drafts/:uid": optsOf(Services.ai.get_drafts),
        "POST /ai/drafts/:uid/executed": optsOf(Services.ai.post_drafts),
        "DELETE /ai/drafts/:uid": optsOf(Services.ai.delete_drafts),
        "default settings": GetAiDraftConfig(),
    }

    // ---------------------------------------------------------------- Put
    result["01 storing"] = {
        "session (current role)": await put(A_USER, [D1], { kind: "import", body: { plan: PLAN }, body_version: 1 }),
        "API key (use_role)": await put(A_KEY, [D2], { kind: "sql", body: { sql: "CREATE TABLE x (id int)" }, body_version: 2 }),
        // A style body goes through the same validation as saving a layer (a MapLibre style is normalized to the kazamap format; whether the layer exists is not checked)
        "user without a role": await put(B_USER, [D3], { kind: "style", body: { layer_uid: "GOLD-AIDR-LAYR-0001", base_updated_at: "2026-11-23T00:00:00Z", style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle", paint: { "circle-color": "#123456" } }] } } }, body_version: 1 }),
        "not shaped like a uid": await put(A_USER, ["abc"], { kind: "sql", body: {}, body_version: 1 }),
        "no uid": await put(A_USER, [], { kind: "sql", body: {}, body_version: 1 }),
        "has a lower path level": await put(A_USER, [D4, "x"], { kind: "sql", body: {}, body_version: 1 }),
        "call without a uid": await put({ isApi: false, role: "user" }, [D4], { kind: "sql", body: {}, body_version: 1 }),
        "DB rows": await rows(),
        "audit log": audit.take(),
    }

    // ---------------------------------------------------------------- Body shape
    result["02 body shape"] = {
        "unknown kind": await put(A_USER, [D4], { kind: "table", body: {}, body_version: 1 }),
        "not a style shape": await put(A_USER, [D4], { kind: "style", body: {}, body_version: 1 }),
        "style sublayer error": await put(A_USER, [D4], { kind: "style", body: { layer_uid: "GOLD-AIDR-LAYR-0001", base_updated_at: "x", style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "nope" }] } } }, body_version: 1 }),
        // A map-only style (map_uid) and a share (share; only the shape is checked)
        "style map_uid": await put(A_USER, [D4], { kind: "style", body: { layer_uid: "GOLD-AIDR-LAYR-0001", map_uid: "GOLD-AIDR-MAP0-0001", base_updated_at: "x", style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle" }] } } }, body_version: 1 }),
        "style map_uid is not a uid": await put(A_USER, [D4], { kind: "style", body: { layer_uid: "GOLD-AIDR-LAYR-0001", map_uid: "x", base_updated_at: "x", style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle" }] } } }, body_version: 1 }),
        "share": await put(A_USER, [D4], { kind: "share", body: { target: "layer", uid: "GOLD-AIDR-LAYR-0001", all: "none", add_users: [{ user_uid: B_UID, name: "b", email: null, access: "edit", hide_sql: true }], remove_users: [A_UID], public_link: "disable" }, body_version: 1 }),
        "not a share shape": await put(A_USER, [D4], { kind: "share", body: {}, body_version: 1 }),
        "share with nothing to change": await put(A_USER, [D4], { kind: "share", body: { target: "map", uid: "GOLD-AIDR-MAP0-0001" }, body_version: 1 }),
        "share with everyone plus adding a recipient": await put(A_USER, [D4], { kind: "share", body: { target: "map", uid: "GOLD-AIDR-MAP0-0001", all: "view", add_users: [{ user_uid: B_UID, name: "b", email: null, access: "view" }] }, body_version: 1 }),
        "share with hide_sql on a map": await put(A_USER, [D4], { kind: "share", body: { target: "map", uid: "GOLD-AIDR-MAP0-0001", all: "view", all_hide_sql: true }, body_version: 1 }),
        "share with an unknown field": await put(A_USER, [D4], { kind: "share", body: { target: "map", uid: "GOLD-AIDR-MAP0-0001", all: "view", users: [] }, body_version: 1 }),
        "body is an array": await put(A_USER, [D4], { kind: "sql", body: [1], body_version: 1 }),
        "body is a string": await put(A_USER, [D4], { kind: "sql", body: "SELECT 1", body_version: 1 }),
        "no body": await put(A_USER, [D4], { kind: "sql", body_version: 1 }),
        "body_version is 0": await put(A_USER, [D4], { kind: "sql", body: {}, body_version: 0 }),
        "body_version is fractional": await put(A_USER, [D4], { kind: "sql", body: {}, body_version: 1.5 }),
        "extra field": await put(A_USER, [D4], { kind: "sql", body: {}, body_version: 1, user_uid: B_UID }),
        "NUL in a body string (cannot go into jsonb)": await put(A_USER, [D4], { kind: "sql", body: { sql: "SELECT '\u0000'" }, body_version: 1 }),
        "NUL in a body key": await put(A_USER, [D4], { kind: "sql", body: { deep: [{ "a\u0000": 1 }] }, body_version: 1 }),
        "the import plan is validated": await put(A_USER, [D4], { kind: "import", body: { plan: { source: { kind: "url" } } }, body_version: 1 }),
        "the import schedule is validated too": await put(A_USER, [D4], { kind: "import", body: { plan: { ...PLAN, target: { ...PLAN.target, if_exists: "replace" } }, schedule: { pattern: "every day", timezone: "Asia/Tokyo" } }, body_version: 1 }),
        "the contents of an sql body are not inspected (unknown fields, nesting)":await put(A_USER, [D4], { kind: "sql", body: { anything: [{ deep: { x: null } }] }, body_version: 99 }),
        "not stored (only the last one for D4)": await rows(),
    }
    audit.take()

    // ---------------------------------------------------------------- Read (read authorization)
    result["03 reading"] = {
        "owner (session)": await get(A_USER, [D1]),
        "owner (API key)": await get(A_KEY, [D2]),
        "another user gets 404": await get(B_USER, [D1]),
        "admin gets 404 too": await get(ADMIN_USER, [D1]),
        "call without a uid is 404": await get({ isApi: false, role: "user" }, [D1]),
        "unknown uid is 404": await get(A_USER, [MISSING]),
        "not shaped like a uid": await get(A_USER, ["abc"]),
        "has a lower path level": await get(A_USER, [D1, "x"]),
        "B can read their own": await get(B_USER, [D3]),
    }

    // ---------------------------------------------------------------- Re-put
    const bOverwrite = await put(B_USER, [D1], { kind: "sql", body: { sql: "DROP TABLE a" }, body_version: 1 })
    result["04 storing again"] = {
        "cannot store under another user's uid (404)": bOverwrite,
        "A's draft is untouched": await get(A_USER, [D1]),
        "the owner can store again (the role changes too)": await put(A_KEY, [D1], { kind: "import", body: { plan: { ...PLAN, target: { ...PLAN.target, table: "b" } } }, body_version: 1 }),
        "after storing again": await get(A_USER, [D1]),
        "audit log (another user's store-again is draft_put_conflict)": audit.take(),
    }

    // ---------------------------------------------------------------- Executed mark
    result["05 executed marker"] = {
        "owner": await executed(A_USER, [D1, "executed"], { result: { import_id: "GOLD-AIDR-IMPT-0001" } }),
        "readable until expiry even after the marker": await get(A_USER, [D1]),
        "a null result can be attached too": await executed(A_KEY, [D2, "executed"], { result: null }),
        "another user gets 404": await executed(B_USER, [D1, "executed"], { result: {} }),
        "admin gets 404 too": await executed(ADMIN_USER, [D1, "executed"], { result: {} }),
        "unknown operation is 404": await executed(A_USER, [D1, "done"], { result: {} }),
        "no operation is 404": await executed(A_USER, [D1], { result: {} }),
        "too many lower levels is 404": await executed(A_USER, [D1, "executed", "x"], { result: {} }),
        "no result": await executed(A_USER, [D1, "executed"], {}),
        "result is an array": await executed(A_USER, [D1, "executed"], { result: [] }),
        "NUL in result": await executed(A_USER, [D1, "executed"], { result: { error: "x\u0000y" } }),
        "unknown uid is 404": await executed(A_USER, [MISSING, "executed"], { result: {} }),
        "storing again clears the marker": await put(A_USER, [D2], { kind: "sql", body: { sql: "SELECT 1" }, body_version: 1 }),
        "D2 after storing again": await get(A_USER, [D2]),
        "DB rows": await rows(),
        "audit log": audit.take(),
    }

    // ---------------------------------------------------------------- Expiry
    await put(A_USER, [D5], { kind: "sql", body: { sql: "SELECT 5" }, body_version: 1 })
    const age = (uids: string[], days: number) => admin.query(
        `UPDATE ${SYSTEM_SCHEMA}.ai_drafts SET created_at = pg_catalog.now() - pg_catalog.make_interval(days => $2) WHERE uid = ANY($1)`, [uids, days])
    await age([D3, D5], 8)
    const expiredGet = await get(A_USER, [D5])
    const expiredExecuted = await executed(A_USER, [D5, "executed"], { result: {} })
    const expiredOtherPut = await put(B_USER, [D5], { kind: "sql", body: {}, body_version: 1 })
    await age([D4], 8)
    const expiredOwnPut = await put(A_USER, [D4], { kind: "sql", body: { sql: "SELECT 4" }, body_version: 1 })
    audit.take()
    const before = await rows()
    const removed = await CleanupAiDrafts()
    result["06 expiry"] = {
        "expired ones cannot be read (404)": expiredGet,
        "expired ones cannot be marked (404)": expiredExecuted,
        "even expired, another user cannot store (404)": expiredOtherPut,
        "the owner can store over an expired one (expiry renewed)": expiredOwnPut,
        "rows before gc": before.map(r => r.uid),
        "number removed by gc (D3, D5)": removed,
        "rows after gc": (await rows()).map(r => r.uid),
        "gc once more": await CleanupAiDrafts(),
    }

    // ---------------------------------------------------------------- ai.draft settings
    await age([D2], 3)
    const d2Before = await get(A_USER, [D2])
    writeApp({ ai: { draft: { ttl_days: 2, max_body_bytes: 2048 } } })
    const ttl2 = await put(A_USER, [D3], { kind: "sql", body: {}, body_version: 1 })
    const configured = GetAiDraftConfig()
    const d1Short = (await get(A_USER, [D1]) as any).row?.ttl_hours
    const d2Short = await get(A_USER, [D2])
    const d2ShortExecuted = await executed(A_USER, [D2, "executed"], { result: null })
    const shortGc = await CleanupAiDrafts()
    const afterShortGc = (await rows()).map(r => r.uid)
    writeApp({ ai: { draft: { ttl_days: 0.5 } } })
    const ttlHalf = await put(A_USER, [D5], { kind: "sql", body: {}, body_version: 1 })
    writeApp({ ai: { draft: { ttl_days: -1, max_body_bytes: 1.5 } } })
    const bogus = GetAiDraftConfig()
    writeApp({})
    const check = async (draft: unknown) => CheckAiConfig({ draft } as any, {} as any)
    result["07 ai.draft settings"] = {
        "ttl_days: 2": ttl2,
        "ttl_days: 0.5": ttlHalf,
        "reads max_body_bytes: 2048": configured,
        "ill-shaped values fall back to the default": bogus,
        "D2 from 3 days ago (with 7 days)": d2Before,
        "with ttl_days: 2, the stored D1 expires in 2 days too": d1Short,
        "with ttl_days: 2, D2 from 3 days ago cannot be read": d2Short,
        "cannot be marked either": d2ShortExecuted,
        "number removed by gc with ttl_days: 2 (D2)": shortGc,
        "rows after gc": afterShortGc,
        "D1 after returning to the default": (await get(A_USER, [D1]) as any).row?.ttl_hours,
        "CheckAiConfig": {
            "ttl_days: 3": await check({ ttl_days: 3 }),
            "max_body_bytes: 4096": await check({ max_body_bytes: 4096 }),
            "ttl_days: 0": await check({ ttl_days: 0 }),
            "ttl_days: \"7\"": await check({ ttl_days: "7" }),
            "max_body_bytes: 1.5": await check({ max_body_bytes: 1.5 }),
            "max_body_bytes: 0": await check({ max_body_bytes: 0 }),
            "draft is an array": await check([]),
        },
    }
    audit.take()

    // ---------------------------------------------------------------- List and discard
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE uid = ANY($1) OR user_uid = ANY($2)`, [DRAFTS, USERS])
    const styleBody = (map?: string) => ({
        kind: "style", body_version: 1,
        body: { layer_uid: "GOLD-AIDR-LAYR-0001", ...(map ? { map_uid: map } : {}), base_updated_at: "x", style: { type: "kazamap", style: { version: 1, layers: [{ id: "a", type: "circle" }] } } },
    })
    const uids = async (user: Caller) => ((await list(user)) as any).rows.map((r: any) => r.uid)
    await put(A_USER, [D1], { kind: "sql", body: { sql: "SELECT 1" }, body_version: 1 })
    await put(A_KEY, [S1], styleBody())
    await put(A_USER, [S2], styleBody("GOLD-AIDR-MAP0-0001"))
    await put(A_USER, [S3], styleBody())
    await put(B_USER, [S4], styleBody())
    await put(A_USER, [D5], { kind: "sql", body: {}, body_version: 1 })
    await age([D5], 8)
    audit.take()
    result["08 list"] = {
        "own, newest first (S1 replaced by S3; expired D5 and B's S4 not included)": await list(A_USER),
        "B sees only their own": await uids(B_USER),
        "admin sees none": await uids(ADMIN_USER),
        "call without a uid is 404": await list({ isApi: false, role: "user" }),
        "API key is 403 (the owner's drafts of other roles must not be found)": await list(A_KEY),
        "API key still reads a draft by uid": (await get(A_KEY, [S1])).status,
    }
    const othersDiscard = {
        "another user gets 404": await discard(B_USER, [S3]),
        "admin gets 404 too": await discard(ADMIN_USER, [S3]),
        "expired is 404": await discard(A_USER, [D5]),
        "unknown uid is 404": await discard(A_USER, [MISSING]),
        "no uid is 404": await discard(A_USER, []),
        "has a lower path level": await discard(A_USER, [S3, "x"]),
        "nothing was deleted": await uids(A_USER),
    }
    const owner = await discard(A_USER, [S3])
    result["09 discard"] = {
        ...othersDiscard,
        "owner": owner,
        "S1 went with S3; the map's S2 and B's S4 remain": (await rows()).map(r => r.uid),
        "audit log": audit.take(),
    }
    await put(A_USER, [S1], styleBody())
    await put(A_USER, [S3], styleBody())
    await executed(A_USER, [S3, "executed"], { result: null })
    result["10 list after the newest is saved"] = await uids(A_USER)
    audit.take()
} finally {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE uid = ANY($1) OR user_uid = ANY($2)`, [DRAFTS, USERS]).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.end()
    await Close()
}

compareGolden(GOLDEN_PATH, result)
