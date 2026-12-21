// Golden test for the check of switching from simple mode to strict mode (POST /setup/strict_check).
// **It previews role creation, GRANT and ownership transfer, so a human review is expected.** Runs on the real DB (the cluster of GOLDEN_SUPERUSER_URL).
//
// Needs (names starting with golden_ss_; dropped before and after)
// - Database golden_ss_db (postgis), treated as the bundled DB (BUILTIN_DB_INTERNAL_URL points here). kazamap (schema golden_ss_kz) is migrated with
//   the admin user (the golden superuser) as is = the simple default "app user = admin user"
// - Data created in simple mode: public (tables, column sequences, views, MVIEWs) and golden_ss_data (tables, enums, domains, functions, composite types).
//   Another role's table (golden_ss_other; not moved) and what an extension owns (spatial_ref_sys; not moved)
// - The tile-server schema golden_ss_tile (tables) and the cache schema golden_ss_tile_cache (cache tables). The tile-server is fake (only GET /connection)
// - Users (the admin themself, a user without a role, a disabled user, a user with a role), layers, and scheduled imports (with and without a recorded role)
//
// What it checks
// - Wrong shapes, not simple, cannot create a key, the admin has no role, unknown role, the tile-server is unreachable or a different DB
// - Bundled and not split: the shape after splitting, the data schemas whose owner is moved, the SQL to run (password masked), and the number of users, layers and scheduled imports without a role.
//   Stops if a role name to create already exists in the cluster (called via the service endpoint, kazamap_app exists in the golden cluster). Stops if a data schema is not writable by its owner
// - Actually runs the SQL on the admin user (BEGIN to ROLLBACK): owners, privileges, default privileges and memberships are as expected, and the app user can read and write with SET ROLE
// - Bundled and already split: the admin password is required, a wrong one stops, and only what the app user owns is moved
// - Existing DB: create_roles cannot be used; the check of roles (the same as inspect)
// - The admin password does not appear in responses or logs
//
//   cd api && npx tsx test/golden/strict_switch.ts

import http from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import * as yaml from "js-yaml"
import pg from "pg"
import { SUPERUSER_URL, RunService, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "strict_switch.golden.json")

const P = "golden_ss_"
const DB = `${P}db`
const SCHEMA = `${P}kz`
const DATA = `${P}data`
const TILE = `${P}tile`
const CACHE = `${TILE}_cache`
const OTHER = `${P}other`
const APP = `${P}app`
const EXT = `${P}ext`
const EXT_LOGIN = `${P}ext_login`
const EXT_PASSWORD = "golden-ss-ext-pass-1"
const APP_PASSWORD = "golden-ss-app-pass-2"
const TILE_KEY = "golden-tile-key-ss"
const SELF_UID = "GOLD-STSW-ADMN-0001"
const VIEWER = `${P}viewer`
const EDITOR = `${P}editor`
const IMPORTER = `${P}importer`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const SU_PASSWORD = decodeURIComponent(su.password)
const conn = { host: su.hostname, port: Number(su.port || 5432) }
const urlFor = (database: string) => { const u = new URL(SUPERUSER_URL); u.pathname = `/${database}`; return u.toString() }

// ------------------------------------------------------------------ fake tile-server (only GET /connection)

/** user is the tile-server's connection user (the same as the api's; the app user when split). */
const tile = { mode: "same" as "same" | "other" | "down", user: SU_USER }
const stub = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json")
    if (req.headers.authorization !== `Bearer ${TILE_KEY}`) { res.statusCode = 401; return res.end("{}") }
    if (req.method === "GET" && req.url === "/connection") {
        if (tile.mode === "down") { res.statusCode = 500; return res.end("{}") }
        const target = { host: conn.host, port: conn.port, database: tile.mode === "same" ? DB : `${P}elsewhere`, user: tile.user }
        return res.end(JSON.stringify({ result: true, rows: [{ sql_mode: "simple", user: tile.user, target }] }))
    }
    res.statusCode = 404
    res.end("{}")
})
await new Promise<void>(resolve => stub.listen(0, "127.0.0.1", resolve))
process.env.TILE_SERVER_INTERNAL_URL = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`
process.env.TILE_SERVER_API_KEY = TILE_KEY
process.env.TILE_SERVER_SYSTEM_SCHEMA = TILE
process.env.BUILTIN_DB_INTERNAL_URL = urlFor(DB)
// The key goes to a temp directory (only whether it can be created is checked)
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }
process.env.KZ_CONFIG_KEY_FILE = path.join(mkdtempSync(path.join(tmpdir(), "kazamap-golden-ss-key-")), "config.key")

// ------------------------------------------------------------------ collect logs (to check that the password does not appear; not printed in the table)

const logs: string[] = []
const print = (...args: unknown[]) => process.stdout.write(args.join(" ") + "\n")
for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    console[level] = (...args: unknown[]) => { logs.push(args.map(a => a instanceof Error ? `${a.message}\n${a.stack}` : typeof a === "string" ? a : JSON.stringify(a)).join(" ")) }
}

// ------------------------------------------------------------------ prepare the DB

const cluster = new pg.Client({ connectionString: SUPERUSER_URL })
await cluster.connect()
const dropRoles = async () => {
    for (const role of [OTHER, APP, EXT_LOGIN, EXT]) {
        if ((await cluster.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
            await cluster.query(`DROP OWNED BY ${role}`)
            await cluster.query(`DROP ROLE ${role}`)
        }
    }
}
const cleanup = async () => {
    await cluster.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`)
    await dropRoles()
}
await cleanup()
await cluster.query(`CREATE DATABASE ${DB}`)
await cluster.query(`CREATE ROLE ${OTHER} NOLOGIN`)
await cluster.query(`CREATE ROLE ${EXT} NOLOGIN`)
await cluster.query(`CREATE ROLE ${EXT_LOGIN} LOGIN PASSWORD '${EXT_PASSWORD}' IN ROLE ${EXT}`)
const admin = new pg.Client({ connectionString: urlFor(DB) })
await admin.connect()
await admin.query("CREATE EXTENSION IF NOT EXISTS postgis")

// Not split (the app user of db.yaml = the admin user)
const writeDb = (db: Record<string, unknown>) => {
    setupConfig({}, { host: conn.host, port: conn.port, database: DB, user: SU_USER, password: SU_PASSWORD, system_schema: SCHEMA, ...db })
}
writeDb({})
const { Migrate } = await import("../../src/migrate")
await admin.query(`CREATE SCHEMA ${SCHEMA}`)
await Migrate({ client: admin })

// Data created in simple mode (owned by the admin user) and what is not moved
await admin.query(`
    CREATE TABLE public.golden_points (id serial PRIMARY KEY, name text, geom geometry(Point, 4326));
    CREATE VIEW public.golden_points_v AS SELECT id, name FROM public.golden_points;
    CREATE MATERIALIZED VIEW public.golden_points_mv AS SELECT id FROM public.golden_points;
    CREATE SCHEMA ${DATA};
    CREATE TABLE ${DATA}.towns (id bigint GENERATED ALWAYS AS IDENTITY, name text);
    CREATE SEQUENCE ${DATA}.free_seq;
    CREATE TYPE ${DATA}.mood AS ENUM ('ok', 'ng');
    CREATE DOMAIN ${DATA}.posint AS integer CHECK (VALUE > 0);
    CREATE TYPE ${DATA}.pair AS (a int, b int);
    CREATE FUNCTION ${DATA}.twice(x integer) RETURNS integer LANGUAGE sql IMMUTABLE AS 'SELECT x * 2';
    CREATE TABLE public.golden_not_mine (id int);
    ALTER TABLE public.golden_not_mine OWNER TO ${OTHER};
    CREATE SCHEMA ${TILE};
    CREATE TABLE ${TILE}.layers (id int);
    CREATE SCHEMA ${CACHE};
    CREATE TABLE ${CACHE}.c_abc (id int);
`)

// Users, layers, scheduled imports
await admin.query(`INSERT INTO ${SCHEMA}.users (uid, provider, subject, display_name, role) VALUES
    ('${SELF_UID}', 'password', 'self@example.jp', 'Self', 'admin'),
    ('GOLD-STSW-USER-0002', 'password', 'norole@example.jp', 'No role', 'user'),
    ('GOLD-STSW-USER-0003', 'password', 'guest@example.jp', 'Guest', 'guest')`)
await admin.query(`INSERT INTO ${SCHEMA}.users (uid, provider, subject, display_name, role, disabled_at) VALUES
    ('GOLD-STSW-USER-0004', 'password', 'stopped@example.jp', 'Stopped', 'user', pg_catalog.clock_timestamp())`)
await admin.query(`INSERT INTO ${SCHEMA}.users (uid, provider, subject, display_name, role, pg_role, pg_roles) VALUES
    ('GOLD-STSW-USER-0005', 'password', 'hasrole@example.jp', 'Has role', 'user', 'someone', ARRAY['someone'])`)
for (const [uid, role] of [["GOLD-STSW-LAYR-0001", null], ["GOLD-STSW-LAYR-0002", null], ["GOLD-STSW-LAYR-0003", "someone"]]) {
    await admin.query(`INSERT INTO ${SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role)
        VALUES ($1, $2, 'L', 'query', 'SELECT 1', '{"geom_column":"geom"}', $3)`, [uid, SELF_UID, role])
}
for (const role of [null, "someone"]) {
    await admin.query(`INSERT INTO ${SCHEMA}.import_schedules (created_user_uid, source, target, pg_role, pattern, timezone, enabled)
        VALUES ($1, '{}', '{}', $2, '0 0 * * *', 'Asia/Tokyo', true)`, [SELF_UID, role])
}
// Items other than the admin themself (expected to be recordable; those without a role get others_pg_role, those with a role keep their current role)
for (const [uid, owner] of [["GOLD-STSW-LAYR-0004", "GOLD-STSW-USER-0002"], ["GOLD-STSW-LAYR-0005", "GOLD-STSW-USER-0005"]]) {
    await admin.query(`INSERT INTO ${SCHEMA}.map_layers (uid, created_user_uid, name, source_kind, query, geom_column, pg_role)
        VALUES ($1, $2, 'L', 'query', 'SELECT 1', '{"geom_column":"geom"}', NULL)`, [uid, owner])
}
await admin.query(`INSERT INTO ${SCHEMA}.import_schedules (created_user_uid, source, target, pg_role, pattern, timezone, enabled)
    VALUES ('GOLD-STSW-USER-0002', '{}', '{}', NULL, '0 0 * * *', 'Asia/Tokyo', true)`)

const { CheckStrictSwitch, PrepareStrictSwitch, StrictSwitchSql } = await import("@src/manager/setup/strict_switch")
const { default: SetupService } = await import("@src/service/setup")
const { Reload: ReloadDb, Close } = await import("kazamap-shared/helpers/db")
const { ResetConfigKeyring } = await import("kazamap-shared/helpers/config_secret")
const service = SetupService()

/** Turns the destination and superuser name into markers (so the result is the same even if the golden destination changes). */
const normalize = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)
    .replaceAll(`"${conn.host}"`, '"<host>"')
    .replaceAll(`"port":${conn.port}`, '"port":"<port>"')
    .replaceAll(new RegExp(`\\b${SU_USER}\\b(?!_)`, "g"), "<su>"))

const APP_USER = `${P}kazamap_app`
const check = async (body: unknown) => normalize(await CheckStrictSwitch(body, SELF_UID, { appUser: APP_USER }))
const roles = [{ pg_role: VIEWER, access: "read" }, { pg_role: EDITOR, access: "write" }]
const self = { pg_roles: [EDITOR, VIEWER], default_pg_role: EDITOR }
const builtinBody = (over: Record<string, unknown> = {}) => ({ create_roles: roles, self, ...over })

const out: Record<string, unknown> = {}
try {
    // ---------------------------------------------------------------- shapes and preconditions
    out["01 malformed input"] = {
        "no body": await check(null),
        "unknown key": await check({ ...builtinBody(), extra: 1 }),
        "wrong value in schema_access": await check(builtinBody({ schema_access: { public: { [VIEWER]: "admin" } } })),
        "malformed self": await check(builtinBody({ self: { pg_roles: VIEWER, default_pg_role: VIEWER } })),
        "roles written for the bundled DB": await check(builtinBody({ roles: { x: {} } })),
        "su_password without splitting": await check(builtinBody({ su_password: "x" })),
    }
    out["02 own roles and other roles"] = {
        "no self -> STRICT_SWITCH_SELF_ROLES_REQUIRED": await check({ create_roles: roles }),
        "empty self -> STRICT_SWITCH_SELF_ROLES_REQUIRED": await check(builtinBody({ self: { pg_roles: [], default_pg_role: EDITOR } })),
        "unknown role in self": await check(builtinBody({ self: { pg_roles: ["nobody"], default_pg_role: "nobody" } })),
        "the default is not among the usable roles": await check(builtinBody({ self: { pg_roles: [VIEWER], default_pg_role: EDITOR } })),
        "others_pg_role is an unknown role": await check(builtinBody({ others_pg_role: "nobody" })),
        "resave_role is an unknown role": await check(builtinBody({ resave_role: "nobody" })),
        "no create_roles -> STRICT_SWITCH_ROLES_REQUIRED": await check({ self }),
        "a create_roles name overlaps the owner role": await check(builtinBody({ create_roles: [{ pg_role: SCHEMA, access: "write" }], self: { pg_roles: [SCHEMA], default_pg_role: SCHEMA } })),
        "a create_roles name overlaps the tile-server schema": await check(builtinBody({ create_roles: [{ pg_role: TILE, access: "write" }], self: { pg_roles: [TILE], default_pg_role: TILE } })),
    }

    // ---------------------------------------------------------------- bundled and not split
    const ok = await PrepareStrictSwitch(builtinBody({ others_pg_role: VIEWER }), SELF_UID, { appUser: APP_USER })
    out["03 bundled, not split (passes)"] = normalize(ok.result)
    const resavable = async (over: Record<string, unknown>) => {
        const r = (await CheckStrictSwitch(builtinBody(over), SELF_UID, { appUser: APP_USER })) as Record<string, unknown>
        return Object.fromEntries(["status", "layers_without_role", "layers_resavable", "schedules_without_role", "schedules_resavable"].map(k => [k, r[k]]))
    }
    out["03b expected to be recordable"] = {
        "others_pg_role is viewer (only the user's own)": await resavable({ others_pg_role: VIEWER }),
        "others_pg_role is editor (also those of people without a role)": await resavable({ others_pg_role: EDITOR }),
        "no others_pg_role": await resavable({}),
    }
    // If the original name already exists in the cluster it becomes _2. Candidates that collide with the role names to create are skipped
    await cluster.query(`CREATE ROLE ${APP_USER} NOLOGIN`)
    try {
        const appUserOf = async (over: Record<string, unknown> = {}) =>
            ((await CheckStrictSwitch(builtinBody(over), SELF_UID, { appUser: APP_USER })).separate?.app_user ?? "").replace(P, "<P>")
        out["03c the app user's name already exists"] = {
            "the original name exists -> _2": await appUserOf(),
            "a role name that _2 would create -> _3": await appUserOf({
                create_roles: [...roles, { pg_role: `${APP_USER}_2`, access: "read" }],
            }),
        }
    } finally {
        await cluster.query(`DROP ROLE IF EXISTS ${APP_USER}`)
    }
    out["04 a schema the data owner cannot write -> STRICT_SWITCH_OWNER_NOT_WRITER"] = {
        "resave_role is read-only": await check(builtinBody({ resave_role: VIEWER })),
        "schema_access makes the data schema read-only": await check(builtinBody({ schema_access: { [DATA]: { [EDITOR]: "read" } } })),
        "an empty schema (the default import destination) passes even when read-only": ((await check(builtinBody({ schema_access: { public: { [VIEWER]: "write" } } }))) as Record<string, unknown>).status,
        "unknown schema in schema_access": await check(builtinBody({ schema_access: { nowhere: { [EDITOR]: "write" } } })),
        "unknown role in schema_access": await check(builtinBody({ schema_access: { public: { nobody: "write" } } })),
    }
    out["05 privileges per schema (no viewer on data, importer also writes public)"] = normalize((await CheckStrictSwitch(builtinBody({
        create_roles: [...roles, { pg_role: IMPORTER, access: "write" }],
        schema_access: { [DATA]: { [VIEWER]: "none" } },
    }), SELF_UID, { appUser: APP_USER })).sql?.filter(s => !s.startsWith("ALTER ") || s.startsWith("ALTER DEFAULT")))
    // Via the service endpoint (not through the router). The app user name when splitting starts from the default kazamap_app and picks one free in the cluster
    // (the golden cluster has kazamap_app, so it is _2 or later; which one depends on the cluster, so only that it is not kazamap_app is checked)
    const viaService = (await RunService(service.post_strict_check, { data: builtinBody() },
        { userInfo: { user: { isApi: false, role: "admin", uid: SELF_UID } } })).body.rows[0] as Record<string, unknown>
    const serviceAppUser = String((viaService.separate as Record<string, unknown> | undefined)?.app_user ?? "")
    out["06 service endpoint (default name kazamap_app)"] = {
        status: viaService.status,
        "the app user is kazamap_app_<n>": /^kazamap_app_[2-9]$/.test(serviceAppUser),
    }

    // ---------------------------------------------------------------- actually run the SQL (BEGIN to ROLLBACK)
    // Run with 2 writable roles (a non-owner importer can edit the owner's table and REFRESH _live = MAINTAIN of PG17;
    // can INSERT into a serial table created by editor = default privileges on sequences)
    const run = await PrepareStrictSwitch(builtinBody({ create_roles: [...roles, { pg_role: IMPORTER, access: "write" }], others_pg_role: VIEWER }),
        SELF_UID, { appUser: APP_USER })
    if (!run.plan) { throw new Error("the plan is missing") }
    const sql = StrictSwitchSql(run.plan, `'${APP_PASSWORD}'`, () => "'golden-ss-login-pass-3'")
    await admin.query("BEGIN")
    try {
        for (const s of sql) { await admin.query(s) }
        const owners = (await admin.query(`
            SELECT n.nspname || '.' || c.relname AS name, c.relkind::text AS kind, pg_get_userbyid(c.relowner) AS owner
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname IN ('public', '${DATA}', '${TILE}', '${CACHE}') AND c.relkind IN ('r', 'v', 'm', 'S', 'c')
               AND c.relname NOT IN ('spatial_ref_sys')
             ORDER BY 1`)).rows
        const system = (await admin.query(`
            SELECT pg_get_userbyid(c.relowner) AS owner, count(*)::int AS n
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${SCHEMA}' GROUP BY 1 ORDER BY 1`)).rows
        const schemas = (await admin.query(`
            SELECT nspname AS name, pg_get_userbyid(nspowner) AS owner, nspacl::text AS acl FROM pg_namespace
             WHERE nspname IN ('public', '${DATA}', '${SCHEMA}', '${TILE}', '${CACHE}') ORDER BY 1`)).rows
        const others = (await admin.query(`
            SELECT n.nspname || '.' || p.proname AS name, pg_get_userbyid(p.proowner) AS owner FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
             WHERE n.nspname = '${DATA}'
            UNION ALL
            SELECT n.nspname || '.' || t.typname, pg_get_userbyid(t.typowner) FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
             WHERE n.nspname = '${DATA}' AND t.typtype IN ('e', 'd')
            UNION ALL
            SELECT 'public.spatial_ref_sys', pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.spatial_ref_sys'::regclass
            ORDER BY 1`)).rows
        const acl = (await admin.query(`
            SELECT n.nspname || '.' || c.relname AS name, c.relacl::text AS acl FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname IN ('public', '${DATA}') AND c.relkind IN ('r', 'v', 'm', 'S') ORDER BY 1`)).rows
        const defaults = (await admin.query(`
            SELECT pg_get_userbyid(d.defaclrole) AS for_role, n.nspname AS schema, d.defaclobjtype::text AS type, d.defaclacl::text AS acl
              FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace ORDER BY 1, 2, 3`)).rows
        const members = (await admin.query(`
            SELECT pg_get_userbyid(m.roleid) AS role, pg_get_userbyid(m.member) AS member,
                   ${Number((await admin.query("SELECT current_setting('server_version_num') AS v")).rows[0].v) >= 160000 ? "m.inherit_option, m.set_option" : "NULL AS inherit_option, NULL AS set_option"}
              FROM pg_auth_members m WHERE pg_get_userbyid(m.member) LIKE '${P}%' OR pg_get_userbyid(m.roleid) LIKE '${P}%' ORDER BY 1, 2`)).rows
        const attrs = (await admin.query(`
            SELECT rolname AS name, rolcanlogin AS login, rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls AS privileged
              FROM pg_roles WHERE rolname LIKE '${P}%' ORDER BY 1`)).rows
        // As the app user: can write to the kazamap schema (a member of the owner role), can SET ROLE to editor and write, viewer only reads
        const asApp = async (stmts: string[]) => {
            const r: unknown[] = []
            for (const s of stmts) {
                await admin.query("SAVEPOINT s")
                try {
                    const q = await admin.query(s)
                    r.push({ sql: s, ok: true, rows: q.rows })
                    await admin.query("RELEASE SAVEPOINT s")
                } catch (e) {
                    r.push({ sql: s, ok: false, error: (e as Error).message })
                    await admin.query("ROLLBACK TO SAVEPOINT s")
                }
            }
            return r
        }
        const behaviour = await asApp([
            `SET ROLE ${APP_USER}`,
            `SELECT count(*)::int AS n FROM ${SCHEMA}.users_live`,
            `REFRESH MATERIALIZED VIEW ${SCHEMA}.users_live`,
            `SET ROLE ${EDITOR}`,
            `INSERT INTO public.golden_points (name) VALUES ('x') RETURNING id`,
            `REFRESH MATERIALIZED VIEW public.golden_points_mv`,
            `CREATE TABLE ${DATA}.made_by_editor (id serial)`,
            `SET ROLE ${IMPORTER}`,
            `INSERT INTO public.golden_points (name) VALUES ('z') RETURNING id`,
            `REFRESH MATERIALIZED VIEW public.golden_points_mv`,
            `INSERT INTO ${DATA}.made_by_editor DEFAULT VALUES RETURNING id`,
            `SET ROLE ${VIEWER}`,
            `SELECT count(*)::int AS n FROM public.golden_points_v`,
            `SELECT count(*)::int AS n FROM ${DATA}.made_by_editor`,
            `INSERT INTO public.golden_points (name) VALUES ('y')`,
            `SELECT count(*)::int AS n FROM ${SCHEMA}.users_live`,
            "RESET ROLE",
        ])
        out["07 after running"] = normalize({ owners, system, schemas, others, acl, defaults, members, attrs, behaviour })
    } finally {
        await admin.query("ROLLBACK")
    }

    // ---------------------------------------------------------------- tile-server
    tile.mode = "down"
    out["08 tile-server is unreachable -> STRICT_SWITCH_TILE_SERVER_UNREACHABLE"] = await check(builtinBody())
    tile.mode = "other"
    out["09 bundled, tile-server on another DB -> STRICT_SWITCH_TILE_OTHER_DB"] = await check(builtinBody())
    tile.mode = "same"

    // ---------------------------------------------------------------- key, not simple
    process.env.KZ_CONFIG_KEY_AUTOGEN = "off"
    ResetConfigKeyring()
    out["10 cannot create the key -> STRICT_SWITCH_CONFIG_KEY"] = await check(builtinBody())
    delete process.env.KZ_CONFIG_KEY_AUTOGEN
    ResetConfigKeyring()
    writeDb({ sql_mode: "strict", roles: { [EXT]: { user: EXT_LOGIN, password: EXT_PASSWORD } } })
    out["11 already strict -> STRICT_SWITCH_ALREADY_STRICT"] = await check(builtinBody())

    // ---------------------------------------------------------------- bundled and already split
    await cluster.query(`CREATE ROLE ${APP} LOGIN PASSWORD '${APP_PASSWORD}'`)
    await admin.query(`
        GRANT USAGE ON SCHEMA ${SCHEMA} TO ${APP};
        GRANT SELECT ON ALL TABLES IN SCHEMA ${SCHEMA} TO ${APP};
        GRANT USAGE, CREATE ON SCHEMA ${DATA} TO ${APP};
        SET ROLE ${APP};
        CREATE TABLE ${DATA}.app_made (id int);
        RESET ROLE;
        CREATE TABLE ${CACHE}.c_app (id int);
        ALTER TABLE ${CACHE}.c_app OWNER TO ${APP};
    `)
    await Close()
    writeDb({ user: APP, password: APP_PASSWORD })
    ReloadDb()
    const separated = (over: Record<string, unknown> = {}) => check(builtinBody(over))
    out["12 bundled and split"] = {
        "tile-server connects as the admin user -> STRICT_SWITCH_TILE_SUPERUSER": await separated({ su_password: SU_PASSWORD }),
    }
    tile.user = APP
    out["12 bundled and split"] = {
        ...(out["12 bundled and split"] as Record<string, unknown>),
        "no su_password -> STRICT_SWITCH_SU_REQUIRED": await separated(),
        "wrong su_password -> DB_SU_CONNECT_ERROR": await separated({ su_password: "golden-ss-wrong-4" }),
        "passes": await separated({ su_password: SU_PASSWORD }),
    }

    // ---------------------------------------------------------------- existing DB
    delete process.env.BUILTIN_DB_INTERNAL_URL
    const extSelf = { pg_roles: [EXT], default_pg_role: EXT }
    out["13 existing DB"] = {
        "create_roles cannot be used": await check({ create_roles: roles, self }),
        "no roles -> STRICT_SWITCH_ROLES_REQUIRED": await check({ self: extSelf }),
        "malformed roles": await check({ roles: { [EXT]: { user: EXT_LOGIN, pasword: "x" } }, self: extSelf }),
        "passes (check)": await check({ roles: { [EXT]: { user: EXT_LOGIN, password: EXT_PASSWORD } }, self: extSelf }),
    }

    // ---------------------------------------------------------------- the password does not appear
    const outputs = JSON.stringify(out) + logs.join("\n")
    out["14 no password is exposed"] = Object.fromEntries(Object.entries({ su: SU_PASSWORD, app: APP_PASSWORD, ext: EXT_PASSWORD })
        .map(([k, v]) => [k, !outputs.includes(v)]))
} finally {
    await Close().catch(() => undefined)
    await admin.end().catch(() => undefined)
    await cleanup().catch(e => print("cleanup error", (e as Error).message))
    await cluster.end().catch(() => undefined)
    stub.close()
}

// The log of compareGolden is console.info (collected above), so the result is printed with print
console.info = (...args: unknown[]) => print(...args)
console.error = (...args: unknown[]) => print(...args)
compareGolden(GOLDEN_PATH, out)
process.exit(0)
