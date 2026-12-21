// Golden test for the AI write tools (two_step) and draft tools (draft).
//
// - two_step tools have a confirm input: a first call without it changes nothing (dry-run); a second call with confirm: true changes things
// - edit_rows: row limit (20 rows), key length, geometry columns (GeoJSON; old is a hash of the shape), tables without a PK, dry-run diff matching old, 409 if rows changed before the second call,
//   and an append _live uses kz_uid as its key and adds a version (the base is not_writable; editing it would rewrite versions in place)
// - update_table_meta and rename_layer pass the dry-run's base_updated_at to the second call (missing is an input error, stale is 409)
// - The second call needs the preview's preview_token (skipping the preview, or an input different from the preview, is 409 preview_mismatch); an empty uid or "." is 400
// - draft tools store a draft and return open_url (/draft/<uid>) and role (the role the api recorded as current). Errors in a Plan, schedule or SQL are returned before storing
// - A draft is readable only by its owner (GET /ai/drafts/:uid works for the user who stored it; other users get 404)
//
//   cd api && npx tsx test/golden/ai_write_tools.ts
//
// Uses the dev DB (GOLDEN_SUPERUSER_URL) and Redis (GOLDEN_REDIS_URL; keys get the golden_aiwrite: prefix and are removed at the end). tile-server is a stub

import "ansuko/plugins/prototype"
import _ from "ansuko"
import { writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo } from "node:net"
import path from "node:path"
import { fileURLToPath } from "node:url"
import bodyParser from "body-parser"
import cookieParser from "cookie-parser"
import express from "express"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, compareGolden, packGoldenPath, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
// Output depends on the era-name format (eras in the ja_jp pack); the core's expected output assumes no pack
const GOLDEN_PATH = packGoldenPath(path.join(HERE, "ai_write_tools.golden.json"))
const REDIS_URL = new URL(process.env.GOLDEN_REDIS_URL ?? "redis://localhost:6380/15")
const ORIGIN = "https://kazamap.example.jp"

const USER_UID = "GOLD-AIWR-USER-0001"
const OTHER_UID = "GOLD-AIWR-OTHR-0001"
const UIDS = [USER_UID, OTHER_UID]
const ROLE = "golden_aiw_r"

setupConfig({ tile_server_endpoint: "/tiles", sql_access: "user", role_check_cache_sec: 0 })
const configDir = process.env.CONFIG_DIR!
writeFileSync(path.join(configDir, "auth.yaml"), yaml.dump({ type: "password", min_length: 12 }))
writeFileSync(path.join(configDir, "redis.yaml"), yaml.dump({ host: REDIS_URL.hostname, port: Number(REDIS_URL.port || 6379), db: Number(REDIS_URL.pathname.slice(1) || 0) }))
process.env.REDIS_PREFIX = "golden_aiwrite:"

// ---- tile-server stub (enough to create query layers and tolerate calls made on rename; same as ai_tools.ts) ----
const registered = new Map<string, Record<string, unknown>>()
const stub = http.createServer((req, res) => {
    let body = ""
    req.on("data", c => { body += c })
    req.on("end", () => {
        const send = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)) }
        const url = new URL(req.url ?? "/", "http://stub")
        if (req.method === "GET" && url.pathname === "/layers") {
            const ids = (url.searchParams.get("ids") ?? "").split(",")
            return send(200, { result: true, rows: ids.flatMap(id => registered.get(id) ?? []) })
        }
        if (req.method !== "POST" || url.pathname !== "/layers") { return send(404, {}) }
        const id = String((JSON.parse(body) as Record<string, unknown>).layer_id)
        const row = { layer_id: id, cache_buster: "1", srid: 4326, tile_url_template: `/tiles/${id}/{z}/{x}/{y}.pbf` }
        registered.set(id, row)
        send(201, { result: true, rows: [row] })
    })
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { default: AppRouter } = await import("@src/router")
const { default: AuthGateway } = await import("@src/gateway/auth")
const { default: CsrfGateway } = await import("@src/gateway/csrf")
const { createSession, COOKIE_NAME } = await import("@src/manager/session")
const { Close } = await import("kazamap-shared/helpers/db")
const Redis = await import("kazamap-shared/helpers/redis")
const { AI_TOOLS, AI_EDIT_ROWS_MAX, AiToolByName, FetchApiCaller, RunAiTool } = await import("kazamap-shared/ai/tools")
const { BuildLiveDdl } = await import("@src/manager/ingest/write")

const app = express()
app.use(bodyParser.json({ limit: "2mb" }))
app.use(cookieParser())
app.use(CsrfGateway)
app.use(AuthGateway)
app.use(AppRouter)
const server = http.createServer(app)
await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve))
const API_BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const sessionCaller = (sid: string) => FetchApiCaller(API_BASE, { headers: () => ({ cookie: `${COOKIE_NAME}=${sid}` }) })
const keyCaller = (key: string) => FetchApiCaller(API_BASE, { apiKey: key })

const run = (caller: ReturnType<typeof FetchApiCaller>, name: string, input: unknown = {}, role?: string | null) =>
    RunAiTool(AiToolByName(name)!, { api: caller, origin: ORIGIN, role }, input)
/**
 * Preview -> second call (with the preview's preview_token). The preview uses the same input without base_updated_at (old in edit_rows is outside the mark)
 */
const confirmed = async (caller: ReturnType<typeof FetchApiCaller>, name: string, input: Record<string, unknown>, role?: string | null) => {
    const { base_updated_at: _base, ...dryInput } = input
    const dry = await run(caller, name, dryInput)
    const token = dry.ok ? (dry.value as Record<string, unknown> | undefined)?.preview_token : undefined
    return run(caller, name, { ...input, ...(token ? { preview_token: token } : {}), confirm: true }, role)
}
/** A second call that passes the preview's base_updated_at unchanged (nothing changed after the preview) */
const confirmedNow = async (caller: ReturnType<typeof FetchApiCaller>, name: string, input: Record<string, unknown>, role?: string | null) => {
    const dry = await run(caller, name, input)
    const value = dry.ok ? dry.value as Record<string, unknown> | undefined : undefined
    return run(caller, name, { ...input, base_updated_at: value?.base_updated_at, preview_token: value?.preview_token, confirm: true }, role)
}
const brief = (o: Awaited<ReturnType<typeof run>>) => o.ok ? "ok" : `${o.error.status} ${o.error.reason}`
const userOf = (uid: string, role: string) => ({ isApi: false, role, uid, provider: "password", subject: `${uid.toLowerCase()}@example.jp` })

const FIXTURE_SQL = `
DROP SCHEMA IF EXISTS golden_aiw CASCADE;
CREATE SCHEMA golden_aiw;
GRANT USAGE ON SCHEMA golden_aiw TO ${ROLE};
CREATE TABLE golden_aiw.items (id int PRIMARY KEY, name text NOT NULL, note text, attrs jsonb, geom geometry(Point, 4326));
INSERT INTO golden_aiw.items VALUES
    (1, 'one', NULL, '{"a": 1}', ST_SetSRID(ST_MakePoint(139, 35), 4326)),
    (2, 'two', 'n2', NULL, NULL),
    (3, 'three', NULL, NULL, NULL);
CREATE TABLE golden_aiw.nokey (id int, name text);
CREATE MATERIALIZED VIEW golden_aiw.items_mv AS SELECT id, name FROM golden_aiw.items;
GRANT SELECT, INSERT, UPDATE, DELETE ON golden_aiw.items, golden_aiw.nokey TO ${ROLE};
GRANT SELECT ON golden_aiw.items_mv TO ${ROLE};
CREATE TABLE golden_aiw.logs (
    kz_id CHAR(19) NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 19),
    kz_uid CHAR(19) NOT NULL DEFAULT substr(md5(random()::text || clock_timestamp()::text), 1, 19),
    kz_created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    kz_deleted_at TIMESTAMPTZ,
    kz_created_user_uid CHAR(19),
    v text,
    PRIMARY KEY (kz_id)
);
INSERT INTO golden_aiw.logs (kz_id, kz_uid, kz_created_at, v) VALUES ('AIWV-0000-0000-0001', 'AIWL-0000-0000-0001', '2026-10-01T00:00:00Z', 'first');
GRANT SELECT, INSERT, UPDATE, DELETE ON golden_aiw.logs TO ${ROLE};
`

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}
const cleanup = async () => {
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.shares WHERE created_user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.maps WHERE created_user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.map_layers WHERE created_user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.user_api_keys WHERE user_uid = ANY($1)`, [UIDS])
    await admin.query(`DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = ANY($1)`, [UIDS])
    await admin.query("DROP SCHEMA IF EXISTS golden_aiw CASCADE")
}
const itemsNow = async () => (await admin.query("SELECT id, name, note, attrs FROM golden_aiw.items ORDER BY id")).rows

try {
    // ---------------------------------------------------------------- Tool definitions (no DB)
    result["00 write and draft tools"] = AI_TOOLS.filter(t => t.confirm !== "none" || ["get_import_plan_schema", "try_date_format", "inspect_source"].includes(t.name)).map(t => ({
        name: t.name,
        confirm: t.confirm,
        sends: t.sends,
        "input has confirm": Object.hasOwn(t.inputSchema.properties, "confirm"),
    }))

    // ---------------------------------------------------------------- Setup
    await cleanup()
    await admin.query(resetSql([ROLE]))
    await admin.query(`GRANT ${ROLE} TO kazamap_app`)
    await admin.query(FIXTURE_SQL)
    // An append _live (row version history). The owner is a role so it can be REFRESHed
    for (const ddl of BuildLiveDdl("golden_aiw", "logs", "logs_live", ["v"], [])) { await admin.query(ddl) }
    await admin.query(`ALTER MATERIALIZED VIEW golden_aiw.logs_live OWNER TO ${ROLE}`)
    await admin.query(
        `INSERT INTO ${SYSTEM_SCHEMA}.users (uid, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles) VALUES
            ($1, 'password', 'gold-aiwr-user-0001@example.jp', 'u@example.jp', 'x', 'u', 'admin', $3, ARRAY[$3]),
            ($2, 'password', 'gold-aiwr-othr-0001@example.jp', 'o@example.jp', 'x', 'o', 'user', $3, ARRAY[$3])`,
        [...UIDS, ROLE],
    )
    await Redis.Clear()
    // The user is admin (can change table metadata). Rows and queries run with the role's privileges
    const user = sessionCaller(await createSession({ user: userOf(USER_UID, "admin") as any }))
    const other = sessionCaller(await createSession({ user: userOf(OTHER_UID, "user") as any }))
    const scanned = await user.request("POST", "/tables/scan")
    const issued = await user.request("POST", "/auth/api_key", { body: { label: "golden ai write tools" } })
    const key = keyCaller((issued.body as any)?.rows?.[0]?.key)
    result["01 setup"] = { "scan": scanned.status, "API key issue": issued.status }
    const uidOf = async (name: string) =>
        (await admin.query(`SELECT uid::text FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_aiw' AND table_name = $1`, [name])).rows[0]?.uid as string
    const items = await uidOf("items")
    const nokey = await uidOf("nokey")
    const mv = await uidOf("items_mv")
    // Shaped like an imported append set (same as tables_history.ts)
    const logs = await uidOf("logs")
    const logsLive = await uidOf("logs_live")
    await admin.query(`
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET type = 'kazamap' WHERE uid IN ($1, $2);
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET has_live = true, live_uid = $2 WHERE uid = $1;
        REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.tables_info_live;`.replace(/\$1/g, `'${logs}'`).replace(/\$2/g, `'${logsLive}'`))
    const named = (o: unknown) => JSON.parse(JSON.stringify(o)
        .replaceAll(items ?? "\0", "<items>").replaceAll(mv ?? "\0", "<items_mv>").replaceAll(nokey ?? "\0", "<nokey>"))

    // ---------------------------------------------------------------- edit_rows
    const edit = {
        uid: items,
        inserts: [{ values: [{ column: "id", value: "4" }, { column: "name", value: "four" }, { column: "attrs", value: "{\"b\": [1, 2]}" }] }],
        updates: [
            { key: ["1"], set: [{ column: "name", value: "ONE" }, { column: "note", value: "edited" }], old: [{ column: "name", value: "one" }, { column: "note", is_null: true }] },
            { key: ["2"], set: [{ column: "note", is_null: true }], old: [{ column: "note", value: "stale" }] },
        ],
        deletes: [{ key: ["3"] }, { key: ["99"] }],
    }
    const before = await itemsNow()
    const dry = await run(user, "edit_rows", edit, ROLE)
    result["10 edit_rows dry-run"] = named(dry)
    result["11 a dry-run changes nothing"] = JSON.stringify(await itemsNow()) === JSON.stringify(before)
    result["12 a row with a stale old gives conflict on the second call (nothing changes)"] = {
        "result": brief(await confirmed(user, "edit_rows", { ...edit, deletes: [{ key: ["3"] }] })),
        "unchanged": JSON.stringify(await itemsNow()) === JSON.stringify(before),
    }
    const good = { ...edit, updates: [edit.updates[0]], deletes: [{ key: ["3"] }] }
    result["13 the second call changes"] = named(await confirmed(user, "edit_rows", good, ROLE))
    result["14 changed rows"] = await itemsNow()
    result["14b linking the preview to the second call"] = {
        "skipping the preview": brief(await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }], confirm: true })),
        "input differing from the preview": await (async () => {
            const d = await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }] })
            return brief(await run(user, "edit_rows", { uid: items, deletes: [{ key: ["1"] }], preview_token: (d as any).value?.preview_token, confirm: true }))
        })(),
        "bogus token": brief(await run(user, "scan_tables", { preview_token: "0123456789abcdef", confirm: true })),
        "shape of the preview token": /^[0-9a-f]{28}$/.test(String((await run(user, "scan_tables", {}) as any).value?.preview_token)),
        // A preview older than 10 minutes (advance the clock, then make the second call)
        "stale preview": await (async () => {
            const d = await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }] })
            const now = Date.now
            Date.now = () => now() + 10 * 60 * 1000 + 1000
            try {
                return brief(await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }], preview_token: (d as any).value?.preview_token, confirm: true }))
            } finally {
                Date.now = now
            }
        })(),
        "token with the time rewritten": await (async () => {
            const d = await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }] })
            const t = String((d as any).value?.preview_token)
            return brief(await run(user, "edit_rows", { uid: items, deletes: [{ key: ["2"] }], preview_token: t.slice(0, 16) + (parseInt(t.slice(16), 16) + 1).toString(16).padStart(12, "0"), confirm: true }))
        })(),
        "unchanged": (await itemsNow()).map(r => r.id),
    }
    result["14c empty and dot uids"] = {
        "empty": brief(await run(user, "update_table_meta", { uid: "", tags: ["x"] })),
        "dot": brief(await run(user, "rename_layer", { uid: ".", name: "x" })),
        "double dot": brief(await run(user, "edit_rows", { uid: "..", deletes: [{ key: ["1"] }] })),
    }
    result["15 edit_rows input errors"] = {
        "empty": brief(await run(user, "edit_rows", { uid: items })),
        [`${AI_EDIT_ROWS_MAX + 1} rows`]: brief(await run(user, "edit_rows", { uid: items, deletes: Array.from({ length: AI_EDIT_ROWS_MAX + 1 }, (_, i) => ({ key: [String(i + 100)] })) })),
        "key length": brief(await run(user, "edit_rows", { uid: items, deletes: [{ key: ["1", "2"] }] })),
        "non-GeoJSON value in a geometry column": brief(await run(user, "edit_rows", { uid: items, inserts: [{ values: [{ column: "id", value: "9" }, { column: "name", value: "x" }, { column: "geom", value: "POINT(1 1)" }] }] })),
        "old of a geometry column is not a hash": brief(await run(user, "edit_rows", { uid: items, updates: [{ key: ["1"], set: [{ column: "geom", value: "{\"type\":\"Point\",\"coordinates\":[1,1]}" }], old: [{ column: "geom", value: "POINT(139 35)" }] }] })),
        "unknown column": brief(await run(user, "edit_rows", { uid: items, inserts: [{ values: [{ column: "nope", value: "x" }] }] })),
        "both value and is_null": brief(await run(user, "edit_rows", { uid: items, inserts: [{ values: [{ column: "note", value: "x", is_null: true }] }] })),
        "old is missing": brief(await run(user, "edit_rows", { uid: items, updates: [{ key: ["1"], set: [{ column: "note", value: "x" }], old: [] }] })),
        "non-JSON value in a json column": brief(await run(user, "edit_rows", { uid: items, inserts: [{ values: [{ column: "id", value: "9" }, { column: "name", value: "x" }, { column: "attrs", value: "{nope" }] }] })),
        "table without a PK": brief(await run(user, "edit_rows", { uid: nokey, deletes: [{ key: ["1"] }] })),
        "constraint violation on the second call": brief(await confirmed(user, "edit_rows", { uid: items, inserts: [{ values: [{ column: "id", value: "1" }, { column: "name", value: "dup" }] }] })),
    }

    // Geometry column: dry-run returns current_hash; passing it as old makes the second call change it
    const moved = "{\"type\":\"Point\",\"coordinates\":[140.5,36.25]}"
    const geomDry = await run(user, "edit_rows", {
        uid: items,
        inserts: [{ values: [{ column: "id", value: "5" }, { column: "name", value: "five" }, { column: "geom", value: "{\"type\":\"Point\",\"coordinates\":[141,37]}" }] }],
        updates: [{ key: ["1"], set: [{ column: "geom", value: moved }], old: [{ column: "geom", is_null: true }] }],
    }, ROLE)
    const geomChange = (geomDry as any).value?.updates?.[0]?.changes?.[0]
    const hash = geomChange?.current_hash as string | undefined
    result["16 geometry column dry-run"] = named({ ...geomDry, value: { ...(geomDry as any).value, updates: [{ ...(geomDry as any).value?.updates?.[0], changes: [{ ...geomChange, current_hash: /^[0-9a-f]{32}$/.test(hash ?? "") }] }] } })
    result["17 geometry column second call"] = {
        "stale old (null) is conflict": brief(await confirmed(user, "edit_rows", { uid: items, updates: [{ key: ["1"], set: [{ column: "geom", value: moved }], old: [{ column: "geom", is_null: true }] }] })),
        "passing current_hash": named(await confirmed(user, "edit_rows", {
            uid: items,
            inserts: [{ values: [{ column: "id", value: "5" }, { column: "name", value: "five" }, { column: "geom", value: "{\"type\":\"Point\",\"coordinates\":[141,37]}" }] }],
            updates: [{ key: ["1"], set: [{ column: "geom", value: moved }], old: [{ column: "geom", value: hash ?? "" }] }],
        }, ROLE)),
        "changed geometry": (await admin.query("SELECT id, ST_AsText(geom) AS geom FROM golden_aiw.items WHERE id IN (1, 5) ORDER BY id")).rows,
    }

    // An append _live (row version history): the key is kz_uid and versions are added. Editing the base would change versions in place, so it is not_writable
    const liveNamed = (o: unknown) => JSON.parse(JSON.stringify(o).replaceAll(logsLive ?? "\0", "<logs_live>").replaceAll(logs ?? "\0", "<logs>"))
    const describeOf = async (uid: string) => {
        const d = await run(user, "describe_table", { uid }) as any
        return d.ok ? { edit_key_columns: d.value.edit_key_columns, row_history: d.value.row_history ?? false, live_uid: d.value.live_uid ?? null } : brief(d)
    }
    const liveEdit = { uid: logsLive, updates: [{ key: ["AIWL-0000-0000-0001"], set: [{ column: "v", value: "second" }], old: [{ column: "v", value: "first" }] }] }
    result["18 append _live"] = liveNamed({
        "describe_table of _live": await describeOf(logsLive),
        "describe_table of the base": await describeOf(logs),
        "editing the base is not_writable": brief(await run(user, "edit_rows", { uid: logs, updates: [{ key: ["AIWV-0000-0000-0001"], set: [{ column: "v", value: "x" }], old: [{ column: "v", value: "first" }] }] })),
        "_live dry-run": await run(user, "edit_rows", liveEdit, ROLE),
        "_live second call": await confirmed(user, "edit_rows", liveEdit, ROLE),
        "versions": (await admin.query("SELECT kz_uid, v FROM golden_aiw.logs ORDER BY kz_created_at")).rows,
        "_live values": (await admin.query("SELECT kz_uid, v FROM golden_aiw.logs_live")).rows,
    })

    // ---------------------------------------------------------------- update_table_meta
    const metaDry = await run(user, "update_table_meta", { uid: items, tags: ["ai", "golden"] }, ROLE)
    const base = (metaDry as any).value?.base_updated_at
    result["20 update_table_meta dry-run"] = named({ ...metaDry, value: { ...(metaDry as any).value, base_updated_at: typeof base } })
    result["21 second call without base_updated_at"] = brief(await confirmed(user, "update_table_meta", { uid: items, tags: ["ai"] }))
    result["22 the second call changes"] = named(await confirmed(user, "update_table_meta", { uid: items, tags: ["ai", "golden"], base_updated_at: base }, ROLE))
    result["23 a stale base (differing from the preview's base) is preview_mismatch"] = brief(await confirmed(user, "update_table_meta", { uid: items, is_hidden: true, base_updated_at: base }))
    result["24 nothing to change"] = brief(await run(user, "update_table_meta", { uid: items }))

    // Display name, group and column aliases. They also appear on the read side (describe_table, list_tables search)
    const labelInput = { uid: items, label: "AI items", group: "AI group", column_labels: [{ column: "name", label: "item name" }, { column: "note", label: "" }] }
    const labelDry = await run(user, "update_table_meta", labelInput, ROLE)
    const labelBase = (labelDry as any).value?.base_updated_at
    result["25 update_table_meta display name, group and column aliases"] = {
        "dry-run change": (labelDry as any).value?.change,
        "second call": named(await confirmed(user, "update_table_meta", { ...labelInput, base_updated_at: labelBase }, ROLE)),
        "nonexistent column": brief(await confirmedNow(user, "update_table_meta", { uid: items, column_labels: [{ column: "nope", label: "x" }] })),
    }
    const described = await run(user, "describe_table", { uid: items }) as any
    result["26 display names show in the read tools"] = {
        "describe_table": _.pick(described.value ?? {}, ["display_name", "group", "description"]),
        "describe_table columns": (described.value?.columns ?? []).filter((c: any) => c.display_name).map((c: any) => [c.name, c.display_name]),
        "searching list_tables by display name": ((await run(user, "list_tables", { search: "ai items" }) as any).value?.tables ?? [])
            .map((t: any) => _.pick(t, ["schema", "name", "display_name", "group"])),
        "searching list_tables by group": ((await run(user, "list_tables", { search: "AI group" }) as any).value?.total),
    }

    // ---------------------------------------------------------------- save_query_layer, rename_layer
    const layerInput = { name: "golden ai write layer", sql: "SELECT id, geom FROM golden_aiw.items", geom_column: 1 }
    const layerDry = await run(user, "save_query_layer", layerInput, ROLE)
    const layersBefore = (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.map_layers WHERE created_user_uid = $1`, [USER_UID])).rows[0].n
    result["30 save_query_layer dry-run (creates nothing)"] = { ...layerDry, "layer count": layersBefore }
    result["31 save_query_layer syntax error"] = await run(user, "save_query_layer", { ...layerInput, sql: "SELEC id FROM x" }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason })
    const saved = await confirmed(user, "save_query_layer", layerInput, ROLE)
    const layerUid = (saved as any).value?.uid as string | undefined
    const layerNamed = (o: unknown) => JSON.parse(JSON.stringify(o).replaceAll(layerUid ?? "\0", "<layer>"))
    result["32 creating with save_query_layer (tile_url is not returned)"] = layerNamed(saved)
    const renameDry = await run(user, "rename_layer", { uid: layerUid, name: "renamed by ai" }, ROLE)
    const layerBase = (renameDry as any).value?.base_updated_at
    result["33 rename_layer dry-run"] = layerNamed({ ...renameDry, value: { ...(renameDry as any).value, base_updated_at: typeof layerBase } })
    result["34 rename_layer second call"] = layerNamed(await confirmed(user, "rename_layer", { uid: layerUid, name: "renamed by ai", base_updated_at: layerBase }, ROLE))
    result["35 another user's layer"] = brief(await run(other, "rename_layer", { uid: layerUid, name: "x" }))

    // ---------------------------------------------------------------- refresh_table, scan_tables, cancel_import
    const refreshDry = await run(user, "refresh_table", { uid: mv }, ROLE)
    result["40 refresh_table dry-run"] = named({ ...refreshDry, value: { ...(refreshDry as any).value, refresh: Object.keys((refreshDry as any).value?.refresh ?? {}).sort() } })
    result["41 not an MVIEW"] = brief(await run(user, "refresh_table", { uid: items }))
    const scanDry = await run(user, "scan_tables", {}, ROLE)
    result["42 scan_tables dry-run"] = scanDry
    const scanRun = await confirmed(user, "scan_tables", {})
    result["43 scan_tables second call"] = scanRun.ok ? Object.keys(scanRun.value as object).sort() : brief(scanRun)
    result["44 cancel_import (unknown import)"] = brief(await run(user, "cancel_import", { id: "GOLD-NONE-NONE-0001" }))

    // ---------------------------------------------------------------- Drafts
    const plan = {
        version: 1, kind: "table", format: "csv",
        source: { type: "url", url: "https://example.com/a.csv" },
        target: { schema: "public", table: "golden_ai_draft" },
        geometry: { type: "xy", x: "lon", y: "lat", srid: 4326 },
    }
    const drafted = await run(user, "draft_import", { plan: JSON.stringify(plan) }, ROLE)
    const draftUid = (drafted as any).value?.draft_uid as string | undefined
    const draftNamed = (o: unknown) => JSON.parse(JSON.stringify(o).replaceAll(draftUid ?? "\0", "<draft>"))
    result["50 draft_import"] = draftNamed({ ...drafted, value: { ...(drafted as any).value, expires_at: typeof (drafted as any).value?.expires_at } })
    const read = await user.request("GET", `/ai/drafts/${draftUid}`)
    result["51 stored draft (own)"] = draftNamed({ status: read.status, kind: (read.body as any)?.rows?.[0]?.kind, body: (read.body as any)?.rows?.[0]?.body, pg_role: (read.body as any)?.rows?.[0]?.pg_role })
    result["52 another user gets 404"] = (await other.request("GET", `/ai/drafts/${draftUid}`)).status
    result["53 draft_import errors"] = {
        "not JSON": brief(await run(user, "draft_import", { plan: "{nope" })),
        "Plan shape": await run(user, "draft_import", { plan: JSON.stringify({ ...plan, format: "nope" }) }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, "returns the location": o.error.message.includes("format") }),
    }
    const scheduled = await run(user, "draft_schedule_import", { plan: JSON.stringify({ ...plan, target: { ...plan.target, if_exists: "replace" } }), pattern: "0 3 * * *", timezone: "Asia/Tokyo" }, ROLE)
    result["54 draft_schedule_import"] = scheduled.ok ? { open_url: /^https:\/\/kazamap\.example\.jp\/draft\/[0-9A-Z-]{19}$/.test((scheduled as any).open_url), role: (scheduled as any).role } : brief(scheduled)
    result["55 draft_schedule_import errors"] = {
        "if_exists is error": brief(await run(user, "draft_schedule_import", { plan: JSON.stringify(plan), pattern: "0 3 * * *", timezone: "Asia/Tokyo" })),
        "cron": brief(await run(user, "draft_schedule_import", { plan: JSON.stringify({ ...plan, target: { ...plan.target, if_exists: "replace" } }), pattern: "every day", timezone: "Asia/Tokyo" })),
    }
    const sqlDraft = await run(key, "draft_sql", { sql: "UPDATE golden_aiw.items SET note = 'by draft' WHERE id = 2", search_path: ["golden_aiw"] })
    result["56 draft_sql (API key; the role is the key's use_role)"] = sqlDraft.ok
        ? { open_url: /^https:\/\/kazamap\.example\.jp\/draft\/[0-9A-Z-]{19}$/.test((sqlDraft as any).open_url), role: (sqlDraft as any).role, "not executed": (await itemsNow()).find(r => r.id === 2)?.note }
        : brief(sqlDraft)
    result["57 draft_sql syntax error"] = brief(await run(user, "draft_sql", { sql: "UPDAT x" }))
    result["57b draft_sql takes one statement only"] = brief(await run(user, "draft_sql", { sql: "UPDATE golden_aiw.items SET note = 'a' WHERE id = 2; UPDATE golden_aiw.items SET note = 'b' WHERE id = 3" }))
    // Style: get_layer reads the style, columns and fonts, and draft_style stores a draft that replaces the whole style. A MapLibre style is accepted too and stored in the kazamap format
    const gotLayer = await run(user, "get_layer", { uid: layerUid }, ROLE)
    result["57c get_layer"] = layerNamed(gotLayer.ok ? { ...gotLayer, value: { ...(gotLayer as any).value, updated_at: typeof (gotLayer as any).value?.updated_at } } : brief(gotLayer))
    result["57d get_layer (another user's layer)"] = brief(await run(other, "get_layer", { uid: layerUid }))
    const maplibre = [{ id: "pts", type: "circle", paint: { "circle-color": "#e53935", "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 2, 14, 6] } }]
    const styled = await run(user, "draft_style", { layer_uid: layerUid, style: JSON.stringify(maplibre) }, ROLE)
    const styleUid = (styled as any).value?.draft_uid as string | undefined
    const styleRead = styleUid ? await user.request("GET", `/ai/drafts/${styleUid}`) : null
    const styleBody = (styleRead?.body as any)?.rows?.[0]?.body
    result["57e draft_style (MapLibre array)"] = layerNamed({
        ok: styled.ok,
        kind: (styled as any).value?.kind,
        open_url: /^https:\/\/kazamap\.example\.jp\/draft\/[0-9A-Z-]{19}$/.test((styled as any).open_url ?? ""),
        role: (styled as any).role,
        "stored body (kazamap format)": styleBody ? { ...styleBody, base_updated_at: typeof styleBody.base_updated_at } : null,
        "the layer is unchanged": (await admin.query(`SELECT style FROM ${SYSTEM_SCHEMA}.map_layers_live WHERE uid = $1`, [layerUid])).rows[0]?.style ?? null,
    })
    const styleDoc = await run(user, "draft_style", { layer_uid: layerUid, style: JSON.stringify({ version: 8, layers: maplibre }) })
    result["57f draft_style (style document, get_layer shape)"] = {
        "document": styleDoc.ok,
        "get_layer shape": (await run(user, "draft_style", { layer_uid: layerUid, style: JSON.stringify(styleBody?.style ?? {}) })).ok,
    }
    result["57g draft_style errors"] = {
        "not JSON": brief(await run(user, "draft_style", { layer_uid: layerUid, style: "[nope" })),
        "empty": brief(await run(user, "draft_style", { layer_uid: layerUid, style: "[]" })),
        "unknown type": await run(user, "draft_style", { layer_uid: layerUid, style: JSON.stringify([{ id: "x", type: "nope" }]) }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, message: o.error.message }),
        "font not distributed": await run(user, "draft_style", { layer_uid: layerUid, style: JSON.stringify([{ id: "t", type: "symbol", layout: { "text-field": "x", "text-font": ["No Such Font"] } }]) }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, message: o.error.message }),
        "another user's layer": brief(await run(other, "draft_style", { layer_uid: layerUid, style: JSON.stringify(maplibre) })),
    }

    // ---------------------------------------------------------------- Layers and maps
    const created: Record<string, string> = {}
    const anon = (o: unknown) => {
        let text = JSON.stringify(o)
        for (const [k, v] of Object.entries(created)) { if (v) { text = text.replaceAll(v, `<${k}>`) } }
        return named(layerNamed(JSON.parse(text)))
    }
    const stamp = (o: any) => o?.ok ? { ...o, value: JSON.parse(JSON.stringify(o.value).replace(/"(updated_at|base_updated_at|deleted_at)":"[^"]+"/g, '"$1":"<time>"')) } : brief(o)
    result["60 create_layer"] = await (async () => {
        const dry = await run(user, "create_layer", { table_uid: items }, ROLE)
        const made = await confirmed(user, "create_layer", { table_uid: items, name: "items by ai" }, ROLE)
        created.table_layer = (made as any).value?.uid
        return anon({
            "dry-run (the column can be omitted when there is one; the name is the table's display name)": dry,
            "second call": made,
            "unknown column": brief(await run(user, "create_layer", { table_uid: items, geom_column: "nope" })),
            "table without geometry": brief(await run(user, "create_layer", { table_uid: nokey })),
        })
    })()
    result["61 update_layer_tags"] = await (async () => {
        const dry = await run(user, "update_layer_tags", { uid: created.table_layer, tags: ["ai"] }, ROLE)
        return anon({
            "dry-run": stamp(dry),
            "second call": await confirmed(user, "update_layer_tags", { uid: created.table_layer, tags: ["ai"], base_updated_at: (dry as any).value?.base_updated_at }, ROLE),
            "another user": brief(await run(other, "update_layer_tags", { uid: created.table_layer, tags: [] })),
        })
    })()
    result["62 duplicate_layer"] = await (async () => {
        const made = await confirmed(user, "duplicate_layer", { uid: created.table_layer, name: "copy by ai" }, ROLE)
        created.copy_layer = (made as any).value?.uid
        return anon({ "second call": made, "empty name": brief(await run(user, "duplicate_layer", { uid: created.table_layer, name: " " })) })
    })()
    const mapInput = {
        name: "map by ai",
        layers: [{ layer_uid: created.table_layer }, { layer_uid: layerUid, visible: false, opacity: 0.5 }],
        basemap: "",
        view: { center: [139.7, 35.7], zoom: 10 },
    }
    result["63 create_map"] = await (async () => {
        const dry = await run(user, "create_map", mapInput, ROLE)
        const made = await confirmed(user, "create_map", mapInput, ROLE)
        created.map = (made as any).value?.uid
        return anon({
            "dry-run": dry,
            "second call": stamp(made),
            "errors": {
                "invisible layer": brief(await run(user, "create_map", { name: "x", layers: [{ layer_uid: "GOLD-NONE-NONE-0001" }] })),
                "same layer twice": brief(await run(user, "create_map", { name: "x", layers: [{ layer_uid: created.table_layer }, { layer_uid: created.table_layer }] })),
                "opacity": brief(await run(user, "create_map", { name: "x", layers: [{ layer_uid: created.table_layer, opacity: 2 }] })),
                "range": brief(await run(user, "create_map", { name: "x", view: { center: [200, 0], zoom: 3 } })),
                "unknown basemap": brief(await run(user, "create_map", { name: "x", basemap: "no_such_basemap" })),
            },
        })
    })()
    // Store one map-only style (does update_map carry it over; map_style in get_layer)
    const mapDoc = (await user.request("GET", `/maps/${created.map}`)).body as any
    const mapStyle = { type: "kazamap", style: { version: 1, layers: [{ id: "pts", type: "circle", color: "#1e88e5" }] } }
    await user.request("PUT", `/maps/${created.map}`, {
        body: { base_created_at: mapDoc?.rows?.[0]?.updated_at, layers: mapDoc?.rows?.[0]?.layers.map((l: any) => l.layer_uid === layerUid ? { ...l, style: mapStyle } : l) },
    })
    result["64 list_maps and get_map"] = anon({
        list_maps: ((await run(user, "list_maps", {}) as any).value?.maps ?? []).map((m: any) => ({ ...m, updated_at: typeof m.updated_at })),
        get_map: await run(user, "get_map", { uid: created.map }).then(o => o.ok ? { ...stamp(o), value: { ..._.omit((stamp(o) as any).value, ["basemaps", "default_basemap"]), "has basemaps": Array.isArray((o.value as any).basemaps) } } : brief(o)),
        "another user": brief(await run(other, "get_map", { uid: created.map })),
    })
    result["65 update_map"] = await (async () => {
        const input = { uid: created.map, name: "map by ai (2)", layers: [{ layer_uid: layerUid, visible: true }, { layer_uid: created.copy_layer, opacity: 0.8 }], clear_view: true }
        const dry = await run(user, "update_map", input, ROLE)
        const done = await confirmed(user, "update_map", { ...input, base_updated_at: (dry as any).value?.base_updated_at }, ROLE)
        return anon({
            "dry-run (removed layers; map-specific styles carry over)": stamp(dry),
            "second call": stamp(done),
            "saved map-specific style": (await admin.query(`SELECT layers FROM ${SYSTEM_SCHEMA}.maps_live WHERE uid = $1`, [created.map])).rows[0]?.layers,
            "stale base (differing from the preview's base) is preview_mismatch": brief(await confirmed(user, "update_map", { uid: created.map, name: "x", base_updated_at: (dry as any).value?.base_updated_at })),
            // When something else changes after the preview: with the preview's base it is a 409 from the API; swapping in a re-read base does not match the mark either
            ...await (async () => {
                const later = { uid: created.map, name: "map by ai (3)" }
                const dry2 = await run(user, "update_map", later, ROLE) as any
                await confirmed(user, "update_map", { uid: created.map, name: "map by ai (4)", base_updated_at: (await run(user, "update_map", { uid: created.map, name: "map by ai (4)" }) as any).value?.base_updated_at }, ROLE)
                const fresh = (await run(user, "get_map", { uid: created.map }) as any).value?.updated_at
                return {
                    "changed after the preview (preview's base) is conflict": brief(await run(user, "update_map", { ...later, base_updated_at: dry2.value?.base_updated_at, preview_token: dry2.value?.preview_token, confirm: true }, ROLE)),
                    "re-reading only the base after the preview is preview_mismatch": brief(await run(user, "update_map", { ...later, base_updated_at: fresh, preview_token: dry2.value?.preview_token, confirm: true }, ROLE)),
                }
            })(),
            "nothing to change": brief(await run(user, "update_map", { uid: created.map })),
            "another user": brief(await run(other, "update_map", { uid: created.map, name: "x" })),
        })
    })()
    result["66 get_layer (map-specific style)"] = anon({
        "in the map": await run(user, "get_layer", { uid: layerUid, map_uid: created.map }).then(o => o.ok ? { map: { ...(o.value as any).map, updated_at: "<time>" }, map_style: (o.value as any).map_style, open_url: o.open_url } : brief(o)),
        "not in the map": brief(await run(user, "get_layer", { uid: created.table_layer, map_uid: created.map })),
    })
    result["67 draft_style (map only)"] = await (async () => {
        const drafted = await run(user, "draft_style", { layer_uid: layerUid, map_uid: created.map, style: JSON.stringify(maplibre) }, ROLE)
        const body = (((await user.request("GET", `/ai/drafts/${(drafted as any).value?.draft_uid}`)).body as any)?.rows?.[0]?.body)
        return anon({
            ok: drafted.ok,
            "stored body": body ? { ...body, base_updated_at: typeof body.base_updated_at } : null,
            "layer not in the map": brief(await run(user, "draft_style", { layer_uid: created.table_layer, map_uid: created.map, style: JSON.stringify(maplibre) })),
            "another user's map": brief(await run(other, "draft_style", { layer_uid: layerUid, map_uid: created.map, style: JSON.stringify(maplibre) })),
        })
    })()
    result["68 draft_share"] = await (async () => {
        const drafted = await run(user, "draft_share", { target: "map", uid: created.map, add_users: [{ user: "O@example.jp", access: "view" }], public_link: "enable" }, ROLE)
        const body = (((await user.request("GET", `/ai/drafts/${(drafted as any).value?.draft_uid}`)).body as any)?.rows?.[0]?.body)
        const sqlLayer = await run(user, "draft_share", { target: "layer", uid: layerUid, all: "view", all_hide_sql: true })
        return anon({
            "map (recipient by email)": drafted.ok ? { value: _.omit(drafted.value as object, ["draft_uid", "expires_at"]), role: drafted.role } : brief(drafted),
            "stored body": body,
            "shares are unchanged": (await admin.query(`SELECT count(*)::int AS n FROM ${SYSTEM_SCHEMA}.shares WHERE created_user_uid = $1`, [USER_UID])).rows[0].n,
            "query layer to everyone (SQL hidden)": sqlLayer.ok,
            "errors": {
                "nothing to change": brief(await run(user, "draft_share", { target: "map", uid: created.map })),
                "everyone plus adding a recipient": brief(await run(user, "draft_share", { target: "map", uid: created.map, all: "view", add_users: [{ user: "o@example.jp", access: "view" }] })),
                "hide_sql on a map": brief(await run(user, "draft_share", { target: "map", uid: created.map, all: "view", all_hide_sql: true })),
                "nonexistent recipient": await run(user, "draft_share", { target: "map", uid: created.map, add_users: [{ user: "nobody@example.jp", access: "view" }] }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, message: o.error.message }),
                "removing a recipient who is not shared with": brief(await run(user, "draft_share", { target: "map", uid: created.map, remove_users: ["o@example.jp"] })),
                "not the owner": brief(await run(other, "draft_share", { target: "map", uid: created.map, all: "view" })),
                "disabling a public link that does not exist": brief(await run(user, "draft_share", { target: "map", uid: created.map, public_link: "disable" })),
                "regenerating a public link that does not exist": brief(await run(user, "draft_share", { target: "map", uid: created.map, public_link: "regenerate" })),
            },
        })
    })()
    result["69 delete_map and delete_layer"] = await (async () => {
        const layerDry = await run(user, "delete_layer", { uid: created.copy_layer }, ROLE)
        return anon({
            "delete_layer dry-run (number of maps using it)": layerDry,
            "another user's layer": brief(await run(other, "delete_layer", { uid: created.copy_layer })),
            "delete_layer second call": stamp(await confirmed(user, "delete_layer", { uid: created.copy_layer }, ROLE)),
            "a deleted layer is invisible": brief(await run(user, "get_layer", { uid: created.copy_layer })),
            "missing in get_map": ((await run(user, "get_map", { uid: created.map }) as any).value?.layers ?? []).map((l: any) => _.pick(l, ["layer_uid", "missing"])),
            "specifying opacity on an invisible layer is an error": await (async () => {
                const missing = ((await run(user, "get_map", { uid: created.map }) as any).value?.layers ?? []).find((l: any) => l.missing)?.layer_uid
                const o = await run(user, "update_map", { uid: created.map, layers: [{ layer_uid: layerUid }, { layer_uid: missing, opacity: 0.3 }] })
                return { missing, result: o.ok ? "ok" : `${o.error.status} ${o.error.reason}` }
            })(),
            "delete_map dry-run": await run(user, "delete_map", { uid: created.map }, ROLE),
            "another user's map": brief(await run(other, "delete_map", { uid: created.map })),
            "delete_map second call": await confirmed(user, "delete_map", { uid: created.map }, ROLE),
            "a deleted map is invisible": brief(await run(user, "get_map", { uid: created.map })),
        })
    })()
    result["58 get_import_plan_schema"] = await run(user, "get_import_plan_schema").then(o => o.ok ? { "schema fields": Object.keys((o.value as any).schema ?? {}).sort(), body_version: (o.value as any).body_version } : brief(o))
    // Try a format (calculation only, no DB; era names and AM/PM come from the api pack)
    // today is the day it runs, so only the shape is checked
    const tried = (input: Record<string, unknown>) => run(user, "try_date_format", input)
        .then(o => o.ok ? { ...o.value as object, today: /^\d{4}-\d{2}-\d{2}$/.test((o.value as { today: string }).today) } : brief(o))
    result["58b try_date_format"] = {
        "multiple patterns, trailing characters, blank": await tried({ patterns: ["yyyy/M/d", "yyyy/M/d H:mm"], values: ["2023/4/1", "2023/4/1 10:30", "2023/4/1(土)", "2023/4/123", "４月１日", " "] }),
        "eras and patterns without a year": await tried({ patterns: ["ggge年M月d日", "M月d日"], year: 2025, values: ["令和元年5月1日", "平成31年5月1日", "12月25日"] }),
        "time column and AM/PM": await tried({ patterns: ["ah時m分"], type: "time", values: ["午後1時30分", "PM 2時5分"] }),
        "pattern error": await tried({ patterns: ["yyyy年Q月", "M月d日"], values: ["2023年4月"] }),
        "time column without a time": await tried({ patterns: ["yyyy/M/d"], type: "time", values: ["2023/4/1"] }),
        "input error (type)": await run(user, "try_date_format", { patterns: ["yyyy"], type: "text", values: ["2023"] }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, message: o.error.message }),
        "input error (too many values)": await run(user, "try_date_format", { patterns: ["yyyy"], values: Array.from({ length: 101 }, () => "2023") }).then(o => o.ok ? "ok" : { status: o.error.status, reason: o.error.reason, message: o.error.message }),
    }
    result["59 draft counts (own)"] = (await admin.query(`SELECT kind, count(*)::int AS n FROM ${SYSTEM_SCHEMA}.ai_drafts WHERE user_uid = $1 GROUP BY kind ORDER BY kind`, [USER_UID])).rows
} finally {
    await cleanup().catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query(`REVOKE ${ROLE} FROM kazamap_app`).catch(() => undefined)
    await admin.end()
    await Redis.Clear().catch(() => undefined)
    await Redis.Close()
    await Close()
    server.close()
    stub.close()
}

// The preview mark is derived from a per-process random value, so only its shape is kept
compareGolden(GOLDEN_PATH, JSON.parse(JSON.stringify(result).replace(/"preview_token":"[0-9a-f]{28}"/g, '"preview_token":"<token>"')))
process.exit(0)
