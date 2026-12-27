// Golden test for the version history of an append table's _live rows.
//   GET /tables/:uid/rows/:key/versions   versions of one entity (newest first, changed columns, continuation)
//   GET /tables/:uid/versions/:kz_id      all values of one version (geometry as GeoJSON)
//   GET /tables/:uid/changes              list of changes for the whole table (period required, kind, filters)
//   GET /tables/:uid append_history       whether versions are readable and whether the (kz_created_at) index exists
//   POST /tables/:uid/rows/:key/revert    revert to an earlier version (conflicts, invalid targets, vanished entities, privileges, concurrency, row_reverts)
//   Edits, deletes and reverts also copy columns added to the base after the scan
//
// Creates schema golden_h in the test DB (kazamap_golden), makes a base and _live shaped like an import (BuildLiveDdl), scans, and rewrites
// tables_info to the imported shape. Versions are INSERTed directly with fixed times (only the last one is added through the direct edit API).
//
//   cd api && npx tsx test/golden/tables_history.ts

import "ansuko/plugins/prototype"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { SUPERUSER_URL, SYSTEM_SCHEMA, TEST_USER_UID, compareGolden, resetSql, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "tables_history.golden.json")

setupConfig({ tile_server_endpoint: "/tiles" })
process.env.TILE_SERVER_INTERNAL_URL = "http://127.0.0.1:9"
process.env.TILE_SERVER_API_KEY = "golden-tile-key"

const { Services } = await import("@src/service/index")
const { Close } = await import("kazamap-shared/helpers/db")
const { BuildLiveDdl } = await import("@src/manager/ingest/write")

// golden_livereader: can read only _live (not the base). golden_colreader: can read the base except n.
// golden_writer: can read and write the base but does not own _live (cannot REFRESH).
const ROLES = ["golden_livereader", "golden_colreader", "golden_writer", "golden_owner"]
const MEMBERSHIP = ["golden_livereader", "golden_colreader", "golden_writer"]
const AUTHOR = "GOLD-HIST-USER-0001"

const CLEANUP_SQL = `
DROP SCHEMA IF EXISTS golden_h CASCADE;
DELETE FROM ${SYSTEM_SCHEMA}.users WHERE uid = '${AUTHOR}';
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

const RANDOM_ID = "substr(md5(random()::text || clock_timestamp()::text), 1, 19)"

// Entity A: created -> change v -> change geometry (and json). B: created -> deleted (not in _live). C: created -> deleted -> restored. plain: a non-append table.
const SETUP_SQL = `
CREATE SCHEMA golden_h AUTHORIZATION golden_owner;
GRANT USAGE ON SCHEMA golden_h TO kazamap_app, ${MEMBERSHIP.join(", ")};
SET ROLE golden_owner;
CREATE TABLE golden_h.logs (
    kz_id CHAR(19) NOT NULL DEFAULT ${RANDOM_ID},
    kz_uid CHAR(19) NOT NULL DEFAULT ${RANDOM_ID},
    kz_created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    kz_deleted_at TIMESTAMPTZ,
    kz_created_user_uid CHAR(19),
    v text,
    n int,
    j json,
    geom geometry(Point, 4326),
    PRIMARY KEY (kz_id)
);
CREATE INDEX ON golden_h.logs (kz_uid, kz_created_at);
INSERT INTO golden_h.logs (kz_id, kz_uid, kz_created_at, kz_deleted_at, kz_created_user_uid, v, n, j, geom) VALUES
 ('VA01-0000-0000-0001', 'ENTA-0000-0000-0001', '2026-10-01 00:00:00+00', NULL, '${AUTHOR}', 'a1', 1, '{"k": 1}', 'SRID=4326;POINT(139 35)'),
 ('VA02-0000-0000-0001', 'ENTA-0000-0000-0001', '2026-10-02 00:00:00+00', NULL, '${AUTHOR}', 'a2', 1, '{"k": 1}', 'SRID=4326;POINT(139 35)'),
 ('VA03-0000-0000-0001', 'ENTA-0000-0000-0001', '2026-10-03 00:00:00+00', NULL, '${AUTHOR}', 'a2', 1, '{"k":  2}', 'SRID=4326;POINT(139.5 35.5)'),
 ('VB01-0000-0000-0001', 'ENTB-0000-0000-0001', '2026-10-01 12:00:00+00', NULL, '${AUTHOR}', 'b1', 2, NULL, NULL),
 ('VB02-0000-0000-0001', 'ENTB-0000-0000-0001', '2026-10-04 00:00:00+00', '2026-10-04 00:00:00+00', NULL, 'b1', 2, NULL, NULL),
 ('VC01-0000-0000-0001', 'ENTC-0000-0000-0001', '2026-09-20 00:00:00+00', NULL, '${AUTHOR}', 'c1', 3, NULL, NULL),
 ('VC02-0000-0000-0001', 'ENTC-0000-0000-0001', '2026-10-02 12:00:00+00', '2026-10-02 12:00:00+00', '${AUTHOR}', 'c1', 3, NULL, NULL),
 ('VC03-0000-0000-0001', 'ENTC-0000-0000-0001', '2026-10-05 00:00:00+00', NULL, '${AUTHOR}', 'c1', 3, NULL, NULL),
 -- D: a version whose shape differs by less than the GeoJSON precision (7 digits) (VD02 differs by 1 ulp) and a version whose difference is within the digits (VD03). The period is outside the other cases
 ('VD01-0000-0000-0001', 'ENTD-0000-0000-0001', '2026-08-01 00:00:00+00', NULL, '${AUTHOR}', 'd1', 4, NULL, 'SRID=4326;POINT(139.71 35.68)'),
 ('VD02-0000-0000-0001', 'ENTD-0000-0000-0001', '2026-08-02 00:00:00+00', NULL, '${AUTHOR}', 'd1', 4, NULL, 'SRID=4326;POINT(139.70999999999998 35.68)'),
 ('VD03-0000-0000-0001', 'ENTD-0000-0000-0001', '2026-08-03 00:00:00+00', NULL, '${AUTHOR}', 'd1', 4, NULL, 'SRID=4326;POINT(139.7100002 35.68)'),
 -- E: versions with non-finite coordinates (EWKB; VE02 has x = Infinity, VE03 has x = NaN). They cannot become GeoJSON, so the detail has geojson null and the comparison uses EWKB
 ('VE01-0000-0000-0001', 'ENTE-0000-0000-0001', '2026-07-01 00:00:00+00', NULL, '${AUTHOR}', 'e1', 5, NULL, 'SRID=4326;POINT(139 35)'),
 ('VE02-0000-0000-0001', 'ENTE-0000-0000-0001', '2026-07-02 00:00:00+00', NULL, '${AUTHOR}', 'e1', 5, NULL, '0101000020E6100000000000000000F07F0000000000804140'),
 ('VE03-0000-0000-0001', 'ENTE-0000-0000-0001', '2026-07-03 00:00:00+00', NULL, '${AUTHOR}', 'e1', 5, NULL, '0101000020E6100000000000000000F87F0000000000804140');
CREATE TABLE golden_h.plain (id int PRIMARY KEY, v text);
RESET ROLE;
INSERT INTO ${SYSTEM_SCHEMA}.users (uid, role, pg_role, email, display_name) VALUES ('${AUTHOR}', 'user', NULL, 'history@example.jp', 'history author');
`

type Query = Record<string, string>
const user = (pgRole: string | null) => ({ userInfo: { user: { uid: TEST_USER_UID, role: "user", pgRole } } })

const call = async (method: string, pgRole: string | null, routePath: string[], queryString: Query = {}, data?: unknown) => {
    const def = Services.tables[method] as [Function, unknown]
    const res = await def[0]({ path: routePath, queryString, data }, user(pgRole))
    const body = res.body as any
    return res.statusCode && res.statusCode !== 200
        ? { status: res.statusCode, reason: body?.reason ?? null, ...(body?.detail ? { detail: body.detail } : {}) }
        : { status: 200, ...body.rows[0] }
}

const admin = new pg.Client({ connectionString: SUPERUSER_URL })
await admin.connect()
const result: Record<string, unknown> = {}

let uids = new Map<string, string>()
const uidOf = (name: string) => {
    const uid = uids.get(name)
    if (!uid) { throw new Error(`not scanned: ${name}`) }
    return uid
}
const key = (...values: string[]) => JSON.stringify(values)
const live = "golden_h.logs_live"
const versions = (k: string, q: Query = {}, pgRole: string | null = null, table = live) =>
    call("get_index", pgRole, [uidOf(table), "rows", encodeURIComponent(k), "versions"], q)
const version = (id: string, pgRole: string | null = null) => call("get_index", pgRole, [uidOf(live), "versions", encodeURIComponent(id)])
const changes = (q: Query, pgRole: string | null = null, table = live) => call("get_index", pgRole, [uidOf(table), "changes"], q)
const detail = async (pgRole: string | null = null) => {
    const { base_uid, ...rest } = (await call("get_index", pgRole, [uidOf(live)])).append_history
    return { base_is_logs: base_uid === uidOf("golden_h.logs"), ...rest }
}
const PERIOD = { since: "2026-09-28T00:00:00Z", until: "2026-10-06T00:00:00Z" }
const A = key("ENTA-0000-0000-0001")

try {
    await admin.query(CLEANUP_SQL)
    await admin.query(resetSql(ROLES))
    await admin.query(SETUP_SQL)
    for (const ddl of BuildLiveDdl("golden_h", "logs", "logs_live", ["v", "n", "j", "geom"], ["geom"])) { await admin.query(ddl) }
    await admin.query(`
        ALTER MATERIALIZED VIEW golden_h.logs_live OWNER TO golden_owner;
        GRANT SELECT, INSERT ON ALL TABLES IN SCHEMA golden_h TO kazamap_app;
        GRANT SELECT ON golden_h.logs_live TO golden_livereader, golden_colreader, golden_writer;
        GRANT SELECT, INSERT ON golden_h.logs TO golden_writer;
        GRANT SELECT (kz_id, kz_uid, kz_created_at, kz_deleted_at, kz_created_user_uid, v, j, geom) ON golden_h.logs TO golden_colreader;
        GRANT ${MEMBERSHIP.join(", ")} TO kazamap_app WITH INHERIT FALSE, SET TRUE;
        GRANT golden_owner TO kazamap_app WITH INHERIT TRUE;`)
    const scan = await call("post_scan", null, [])
    if (scan.status !== 200) { throw new Error(`scan failed: ${JSON.stringify(scan)}`) }
    uids = new Map((await admin.query(`
        SELECT table_schema || '.' || table_name AS name, uid FROM ${SYSTEM_SCHEMA}.tables_info_live WHERE table_schema = 'golden_h'`))
        .rows.map(r => [r.name, r.uid]))
    await admin.query(`
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET type = 'kazamap' WHERE uid IN ($1, $2);
        UPDATE ${SYSTEM_SCHEMA}.tables_info SET has_live = true, live_uid = $2 WHERE uid = $1;
        REFRESH MATERIALIZED VIEW ${SYSTEM_SCHEMA}.tables_info_live;`.replace(/\$1/g, `'${uidOf("golden_h.logs")}'`).replace(/\$2/g, `'${uidOf(live)}'`))

    // ---- 1. Versions of one entity ----
    const page1 = await versions(A, { limit: "2" })
    result["01 versions of one entity"] = {
        "all of A (newest first, changed columns, null for the first version, json compared as text, author name)": await versions(A),
        "A, 2 at a time": page1,
        "continuation (before)": await versions(A, { limit: "2", before: page1.next }),
        "vanished entity B (not in _live; latest is the deletion version)": await versions(key("ENTB-0000-0000-0001")),
        "entity C that vanished and came back": await versions(key("ENTC-0000-0000-0001")),
        "a shape difference smaller than the GeoJSON precision does not appear in changed columns (D; VD02 is 1 ulp, VD03 is within 7 digits)": await versions(key("ENTD-0000-0000-0001")),
        "versions with non-finite coordinates are compared by EWKB (E; geom appears in changed columns for both VE02 and VE03)": await versions(key("ENTE-0000-0000-0001")),
        "no such entity -> 404": await versions(key("NONE-0000-0000-0001")),
        "malformed key -> invalid_key": await versions("ENTA"),
        "limit over the maximum -> invalid_limit": await versions(A, { limit: "201" }),
        "limit is 0 -> invalid_limit": await versions(A, { limit: "0" }),
        "malformed before -> invalid_cursor": await versions(A, { before: "[1]" }),
        "unreadable time in before -> invalid_cursor": await versions(A, { before: JSON.stringify(["abc", "x"]) }),
    }

    // ---- 2. One version ----
    result["02 one version"] = {
        "3rd version of A (geometry as GeoJSON, json as it is)": await version("VA03-0000-0000-0001"),
        "deletion version of B": await version("VB02-0000-0000-0001"),
        "version with non-finite coordinates (VE02 of E; geojson is null)": await version("VE02-0000-0000-0001"),
        "no such kz_id -> 404": await version("NONE-0000-0000-0001"),
    }

    // ---- 3. List of changes ----
    const c1 = await changes({ ...PERIOD, limit: "3" })
    result["03 list of changes"] = {
        "everything in the period (insert / update / delete / restore)": await changes(PERIOD),
        "3 at a time": c1,
        "continuation": await changes({ ...PERIOD, limit: "3", before: c1.next }),
        "vanished rows only": await changes({ ...PERIOD, deleted_only: "1" }),
        "filter by author (the deletion of B has no author)": await changes({ ...PERIOD, user: AUTHOR }),
        "outside the period (C is created on 9-20)": await changes({ since: "2026-09-01T00:00:00Z", until: "2026-09-25T00:00:00Z" }),
        "a version whose shape difference is below the GeoJSON precision (VD02 of D) has empty changed columns": await changes({ since: "2026-08-01T00:00:00Z", until: "2026-08-10T00:00:00Z" }),
        "period over 31 days -> invalid_period": await changes({ since: "2026-08-01T00:00:00Z", until: "2026-10-06T00:00:00Z" }),
        "since after until -> invalid_period": await changes({ since: "2026-10-06T00:00:00Z", until: "2026-10-01T00:00:00Z" }),
        "unreadable date-time -> invalid_period": await changes({ since: "yesterday" }),
        "period omitted (last 7 days)": await changes({}).then(r => ({ status: r.status, days: (Date.parse(r.until) - Date.parse(r.since)) / 86400000 })),
    }

    // ---- 4. Privileges and targets ----
    result["04 privileges and targets"] = {
        "role that can read only _live -> versions 403": await versions(A, {}, "golden_livereader"),
        "role that can read only _live -> list 403 too": await changes(PERIOD, "golden_livereader"),
        "append_history for a role that can read only _live": await detail("golden_livereader"),
        "role that cannot read n of the base -> columns without n": await versions(A, { limit: "1" }, "golden_colreader"),
        "non-append table -> 404": await changes(PERIOD, null, "golden_h.plain"),
        "base uid given -> 404 (open with the _live uid)": await versions(A, {}, null, "golden_h.logs"),
    }

    // ---- 5. (kz_created_at) index ----
    const before = await detail()
    await admin.query("CREATE INDEX logs_created_at_partial ON golden_h.logs (kz_created_at) WHERE kz_deleted_at IS NULL")
    const partial = await detail()
    await admin.query("CREATE INDEX ON golden_h.logs (kz_created_at)")
    result["05 append_history"] = { "no index": before, "partial index only": partial, "with index": await detail() }

    // ---- 6. Versions added by direct edit appear ----
    const saved = await call("post_index", null, [uidOf(live), "rows"], {}, { updates: [{ key: A, set: { v: "a3" }, old: { v: "a2" } }] })
    const after = await versions(A, { limit: "2" })
    result["06 after a direct edit"] = {
        "save": saved,
        "latest version (author is the test user, changed column is v)": after.versions?.[0] && {
            changed: after.versions[0].changed, created_user_uid: after.versions[0].created_user_uid,
            latest_is_first: after.latest_kz_id === after.versions[0].kz_id,
        },
    }

    // ---- 7. Revert to an earlier version ----
    const revert = (k: string, data: unknown, pgRole: string | null = null) => call("post_index", pgRole, [uidOf(live), "rows", encodeURIComponent(k), "revert"], {}, data)
    const latestOf = async (k: string) => (await versions(k, { limit: "1" })).latest_kz_id as string
    const liveRow = async (kzUid: string) => (await admin.query(`
        SELECT v, n, j::text AS j, ST_AsText(geom) AS geom FROM golden_h.logs_live WHERE kz_uid = $1`, [kzUid])).rows[0] ?? null
    const baseCount = async () => Number((await admin.query("SELECT count(*) FROM golden_h.logs")).rows[0].count)
    const B = key("ENTB-0000-0000-0001")
    const cur = await latestOf(A)
    const reverted = await revert(A, { to: "VA02-0000-0000-0001", base: cur })
    const afterRevert = await versions(A, { limit: "1" })
    const head = afterRevert.versions?.[0]
    result["07 revert to an earlier version"] = {
        "revert A to VA02": { status: reverted.status, kz_uid: reverted.kz_uid, reverted_from_kz_id: reverted.reverted_from_kz_id, is_latest: reverted.kz_id === afterRevert.latest_kz_id },
        "reverted version (changed columns, author, revert source)": head && { values: head.values, changed: head.changed, created_user_uid: head.created_user_uid, reverted_from_kz_id: head.reverted_from_kz_id },
        "_live shows the reverted values": await liveRow("ENTA-0000-0000-0001"),
        "the revert source also appears in the list of changes": await changes({ since: new Date(Date.now() - 86_400_000).toISOString(), until: new Date(Date.now() + 60_000).toISOString(), limit: "1" })
            .then(r => r.changes?.map((c: any) => ({ kind: c.kind, changed: c.changed, reverted_from_kz_id: c.reverted_from_kz_id }))),
        "row_reverts record": (await admin.query(`SELECT kz_uid, reverted_from_kz_id, created_user_uid, kz_id = $2 AS same_kz_id FROM ${SYSTEM_SCHEMA}.row_reverts WHERE table_uid = $1`,
            [uidOf(live), reverted.kz_id])).rows,
        "with a stale base -> 409 conflict (returns the current latest version)": await revert(A, { to: "VA01-0000-0000-0001", base: cur })
            .then(r => ({ status: r.status, reason: r.reason, latest_is_current: r.detail?.latest_kz_id === reverted.kz_id })),
        "restore vanished entity B": await (async () => {
            const r = await revert(B, { to: "VB01-0000-0000-0001", base: "VB02-0000-0000-0001" })
            return { status: r.status, live: await liveRow("ENTB-0000-0000-0001"), kind: (await changes({ since: new Date(Date.now() - 86_400_000).toISOString(), until: new Date(Date.now() + 60_000).toISOString(), limit: "1" })).changes?.[0]?.kind }
        })(),
    }
    const now = await latestOf(A)
    const before08 = await baseCount()
    result["08 cannot revert"] = {
        "no revert source -> invalid_revert not_found": await revert(A, { to: "NONE-0000-0000-0001", base: now }),
        "version of another entity -> other_entity": await revert(A, { to: "VB01-0000-0000-0001", base: now }),
        "deletion version -> deleted_version": await revert(key("ENTC-0000-0000-0001"), { to: "VC02-0000-0000-0001", base: "VC03-0000-0000-0001" }),
        "the current latest version itself -> latest": await revert(A, { to: now, base: now }),
        "no base in the body -> invalid_body": await revert(A, { to: "VA01-0000-0000-0001" }),
        "unknown key in the body -> invalid_body": await revert(A, { to: "VA01-0000-0000-0001", base: now, x: 1 }),
        "malformed key -> invalid_key": await revert("ENTA", { to: "VA01-0000-0000-0001", base: now }),
        "role that can read only _live -> 403": await revert(A, { to: "VA01-0000-0000-0001", base: now }, "golden_livereader"),
        "role that cannot read or write n of the base -> 403": await revert(A, { to: "VA01-0000-0000-0001", base: now }, "golden_colreader"),
        "can write but does not own _live (cannot REFRESH) -> 403, no version is added": await revert(A, { to: "VA01-0000-0000-0001", base: now }, "golden_writer"),
        "the number of versions does not change": (await baseCount()) === before08,
    }

    // ---- 9. Concurrency ----
    // Two with the same base: only one passes and the other gets 409 (serialized by an advisory lock; the later one sees the new latest version).
    const base9 = await latestOf(A)
    const both = await Promise.all([
        revert(A, { to: "VA01-0000-0000-0001", base: base9 }),
        revert(A, { to: "VA03-0000-0000-0001", base: base9 }),
    ])
    const v9 = (await liveRow("ENTA-0000-0000-0001"))?.v
    // An edit and a revert overlap (whichever comes first, the later one gets 409).
    // The revert target is a version whose v differs from the current one (with the same v, both would pass because the edit's old matches even after the revert).
    const base9b = await latestOf(A)
    const [to9, v9b] = v9 === "a1" ? ["VA02-0000-0000-0001", "a2"] : ["VA01-0000-0000-0001", "a1"]
    const mixed = await Promise.all([
        call("post_index", null, [uidOf(live), "rows"], {}, { updates: [{ key: A, set: { v: "edited" }, old: { v: v9 } }] }),
        revert(A, { to: to9, base: base9b }),
    ])
    result["09 concurrency"] = {
        "two reverts with the same base (statuses sorted)": both.map(r => r.status).sort(),
        "the value of the one that passed is in _live": ["a1", "a2"].includes(v9),
        "an edit and a revert overlap (statuses sorted)": mixed.map(r => r.status).sort(),
        "reason for the later one": mixed.filter(r => r.status !== 200).map(r => r.reason),
        "_live has the value of the one that passed": (await liveRow("ENTA-0000-0000-0001"))?.v === (mixed[0].status === 200 ? "edited" : v9b),
    }

    // ---- 10. Columns added to the base after the scan (tables_info does not know them) ----
    // memo is copied into new versions; twice (generated) is left to PostgreSQL.
    await admin.query(`
        ALTER TABLE golden_h.logs ADD COLUMN memo text, ADD COLUMN twice int GENERATED ALWAYS AS (n * 2) STORED;
        UPDATE golden_h.logs SET memo = 'memo of ' || kz_id;`)
    const newest = async (kzUid: string) => (await admin.query(`
        SELECT kz_id, kz_deleted_at IS NOT NULL AS deleted, v, n, memo, twice FROM golden_h.logs WHERE kz_uid = $1 ORDER BY kz_created_at DESC LIMIT 1`, [kzUid])).rows[0]
    const C10 = key("ENTC-0000-0000-0001")
    const a10 = await newest("ENTA-0000-0000-0001")
    const edited10 = await call("post_index", null, [uidOf(live), "rows"], {}, { updates: [{ key: A, set: { n: 7 }, old: { n: a10.n } }], deletes: [{ key: C10 }] })
    const a10b = await newest("ENTA-0000-0000-0001")
    const c10 = await newest("ENTC-0000-0000-0001")
    const reverted10 = await revert(A, { to: "VA02-0000-0000-0001", base: a10b.kz_id })
    const a10c = await newest("ENTA-0000-0000-0001")
    result["10 columns added to the base after the scan"] = {
        "edit and delete": edited10,
        "the edited version keeps memo of the previous version": { n: a10b.n, twice: a10b.twice, same_memo: a10b.memo === a10.memo },
        "the deletion version keeps memo": { deleted: c10.deleted, memo: c10.memo },
        "revert": reverted10.status,
        "the reverted version has memo of the target": { v: a10c.v, memo: a10c.memo, twice: a10c.twice },
        "a column known from the scan that is gone -> rescan_required": await (async () => {
            await admin.query("ALTER TABLE golden_h.logs RENAME COLUMN n TO n_renamed")
            const r = await call("post_index", null, [uidOf(live), "rows"], {}, { updates: [{ key: A, set: { v: "x" }, old: { v: a10c.v } }] })
            return { status: r.status, reason: r.reason }
        })(),
    }
} finally {
    await admin.query(CLEANUP_SQL).catch(e => console.error("[GOLDEN] cleanup failed", e))
    await admin.query("REVOKE golden_owner FROM kazamap_app").catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.tables_info`).catch(() => undefined)
    await admin.query(`TRUNCATE ${SYSTEM_SCHEMA}.row_reverts`).catch(() => undefined)
    await admin.end()
    await Close()
}

// Hide the ID (random default) of versions added by direct edit. Only the times that were fixed are shown.
compareGolden(GOLDEN_PATH, JSON.parse(JSON.stringify(result).replace(/"[0-9a-f]{19}"/g, '"<id>"')))
