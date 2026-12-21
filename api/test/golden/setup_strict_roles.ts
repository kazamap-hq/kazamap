// Golden test for the strict-mode roles that setup creates in the bundled DB. **It checks role creation and GRANT, so a human review is expected.**
//
// - ReadCreateRolesInput (shared/setup/create_roles.ts): shape of create_roles (name, access, count, collisions). Only for strict, bundled, with the app user split.
//   A name that collides with the connection user, admin user, owner role, kazamap schema or data schema is db_create_roles_name_conflict
// - CreateRolesSql, CacheGrantSql: the SQL to run (the same as what the confirmation screen shows; the password is a masked value). PG16 or later uses WITH INHERIT FALSE, SET TRUE
// - BuildSetupConfigs: adds roles (<pg_role>_login, the created password) from create_roles, and the tile-server's db inherits too. import.default_schema of app.yaml becomes data.
//   CreateRolesOf: invalid_parameter if roles differ from the shape created. CheckDBConfig: returns before connecting when not bundled or not split
// - Real DB (GOLDEN_SUPERUSER_URL; runs in one transaction and ROLLBACKs at the end, so the roles and schema data do not remain):
//   attributes and memberships of the roles created by PrepareStrictRoles, privileges on the data schema, default privileges, INHERIT/SET of the app user's memberships.
//   RoleLoginProblems (the same decision as WarnRoleLogins at startup) reports nothing. A retry (second run) passes and only the login role password changes.
//   Adding another membership to a login role makes the retry DB_CREATE_ROLE_CONFLICT and RoleLoginProblems returns a problem.
//   GRANT on the cache schema (when the tile-server connection user is different, that user also becomes a member)
//
//   cd api && npx tsx test/golden/setup_strict_roles.ts
//
// Needs: roles and schemas starting with golden_scr_ (only inside the transaction). CONFIG_DIR is a temp directory

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_strict_roles.golden.json")

const P = "golden_scr_"
const APP = `${P}app`
const TILE = `${P}tile`
const CACHE = `${P}cache`
const EXTRA = `${P}extra`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-scr-"))
process.env.CONFIG_DIR = tmp
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }
// A destination treated as the bundled DB (IsBuiltinDb looks at the env and at whether the destination and admin user are the same)
process.env.BUILTIN_DB_INTERNAL_URL = "postgres://kazamap:kazamap_init@db:5432/kazamap"

const { CacheGrantSql, CreateRolesSql, DEFAULT_CREATE_ROLES, ReadCreateRolesInput } = await import("kazamap-shared/setup/create_roles")
const { RoleLoginProblems } = await import("kazamap-shared/helpers/role_check")
const { BuildSetupConfigs } = await import("@src/manager/setup")
const { CheckDBConfig, CreateRolesOf, PrepareStrictRoles } = await import("@src/manager/setup/db")
const { UseTileServerSchemas } = await import("@src/manager/tile_schemas")

const MASK = () => "'<password>'"
/** The created password (24 alphanumeric characters) becomes a marker. */
const maskGenerated = (v: unknown): unknown => JSON.parse(JSON.stringify(v, (k, val) =>
    k === "password" && typeof val === "string" ? (/^[A-Za-z0-9]{24}$/.test(val) ? "<generated>" : val) : val))

// ------------------------------------------------------------------ shapes (no DB)

const base = { sql_mode: "strict", host: "db", port: 5432, database: "kazamap", user: "kazamap_app", su_user: "kazamap", su_password: "kazamap_init", system_schema: "kazamap", system_role: "kazamap_owner" }
const readCases: [string, Record<string, unknown>, boolean][] = [
    ["none -> undefined", { ...base }, true],
    ["template -> as is", { ...base, create_roles: DEFAULT_CREATE_ROLES }, true],
    ["empty array -> invalid_parameter", { ...base, create_roles: [] }, true],
    ["not an array -> invalid_parameter", { ...base, create_roles: { viewer: "read" } }, true],
    ["upper case -> invalid_parameter", { ...base, create_roles: [{ pg_role: "Viewer", access: "read" }] }, true],
    ["starts with pg_ -> invalid_parameter", { ...base, create_roles: [{ pg_role: "pg_viewer", access: "read" }] }, true],
    ["reserved name public -> invalid_parameter", { ...base, create_roles: [{ pg_role: "public", access: "read" }] }, true],
    ["over 57 characters -> invalid_parameter", { ...base, create_roles: [{ pg_role: "a".repeat(58), access: "read" }] }, true],
    ["57 characters -> passes", { ...base, create_roles: [{ pg_role: "a".repeat(57), access: "read" }] }, true],
    ["wrong access -> invalid_parameter", { ...base, create_roles: [{ pg_role: "viewer", access: "admin" }] }, true],
    ["unknown key -> invalid_parameter", { ...base, create_roles: [{ pg_role: "viewer", access: "read", password: "x" }] }, true],
    ["duplicate name -> invalid_parameter", { ...base, create_roles: [{ pg_role: "viewer", access: "read" }, { pg_role: "viewer", access: "write" }] }, true],
    ["login role name overlaps another pg_role -> invalid_parameter", { ...base, create_roles: [{ pg_role: "viewer", access: "read" }, { pg_role: "viewer_login", access: "write" }] }, true],
    ["simple -> db_roles_need_strict", { ...base, sql_mode: undefined, create_roles: DEFAULT_CREATE_ROLES }, true],
    ["not bundled -> db_create_roles_not_builtin", { ...base, create_roles: DEFAULT_CREATE_ROLES }, false],
    ["not split -> db_create_roles_need_separate_user", { ...base, user: "kazamap", create_roles: DEFAULT_CREATE_ROLES }, true],
    ["same name as the connecting user -> db_create_roles_name_conflict", { ...base, create_roles: [{ pg_role: "kazamap_app", access: "read" }] }, true],
    ["same name as the owner role -> db_create_roles_name_conflict", { ...base, create_roles: [{ pg_role: "kazamap_owner", access: "read" }] }, true],
    ["same name as the data schema -> db_create_roles_name_conflict", { ...base, create_roles: [{ pg_role: "data", access: "read" }] }, true],
    ["login role has the same name as the admin user -> db_create_roles_name_conflict", { ...base, su_user: "viewer_login", create_roles: DEFAULT_CREATE_ROLES }, true],
]

const run = async () => {
    const out: Record<string, unknown> = {}
    out["01 ReadCreateRolesInput"] = readCases.map(([label, db, builtin]) => ({ label, result: ReadCreateRolesInput(db, { builtin, ownerRole: db.system_role as string }) }))

    out["02 CreateRolesSql (PG16 and later)"] = CreateRolesSql(DEFAULT_CREATE_ROLES, { user: "kazamap_app", adminUser: "kazamap", pg16: true }, MASK)
    out["03 CreateRolesSql (PG15 and earlier, two writes)"] = CreateRolesSql(
        [{ pg_role: "viewer", access: "read" }, { pg_role: "editor", access: "write" }, { pg_role: "importer", access: "write" }],
        { user: "kazamap_app", adminUser: "kazamap", pg16: false }, MASK).map(s => s.sql)
    out["03b CreateRolesSql (PG17 and later, two writes; MAINTAIN is also granted)"] = CreateRolesSql(
        [{ pg_role: "viewer", access: "read" }, { pg_role: "editor", access: "write" }, { pg_role: "importer", access: "write" }],
        { user: "kazamap_app", adminUser: "kazamap", pg16: true, pg17: true }, MASK).map(s => s.sql)
    out["04 CacheGrantSql"] = {
        "tile-server is the same user": CacheGrantSql(DEFAULT_CREATE_ROLES, { cacheSchema: "kazamap_tile_cache", tileUser: "kazamap_app", apiUser: "kazamap_app", pg16: true }),
        "tile-server is a different user": CacheGrantSql(DEFAULT_CREATE_ROLES, { cacheSchema: "kazamap_tile_cache", tileUser: "kazamap_tile", apiUser: "kazamap_app", pg16: true }),
    }

    // Values of the bundled DB (the same destination and admin user as BUILTIN_DB_INTERNAL_URL)
    const builtinDb = { ...base, create_roles: DEFAULT_CREATE_ROLES }
    const configs = BuildSetupConfigs({ db: builtinDb, app: {} })
    out["05 BuildSetupConfigs"] = maskGenerated({
        "db.roles": configs.db.roles,
        "sql_mode and roles of tile_server.db": { sql_mode: configs.tile_server.db?.sql_mode, roles: configs.tile_server.db?.roles },
        "app.import": configs.app.import,
        "an existing import.default_schema is kept": BuildSetupConfigs({ db: builtinDb, app: { import: { default_schema: "mine" } } }).app.import,
        "nothing is added without create_roles": BuildSetupConfigs({ db: { ...base, roles: { viewer: { password: "p" } } }, app: {} }).app.import ?? null,
        "building twice gives different passwords": BuildSetupConfigs({ db: builtinDb, app: {} }).db.roles.viewer.password !== configs.db.roles.viewer.password,
    })

    const consoleError = console.error
    console.error = () => { /* connection error logs are not checked */ }
    try {
        out["06 CreateRolesOf and CheckDBConfig (before connecting)"] = {
            "built shape -> specs": CreateRolesOf(configs.db),
            "roles also written (different name) -> invalid_parameter": CreateRolesOf({ ...builtinDb, roles: { viewer: { user: "someone", password: "p" } } }),
            "host added to roles -> invalid_parameter": CreateRolesOf({ ...configs.db, roles: { ...configs.db.roles, viewer: { ...configs.db.roles.viewer, host: "x" } } }),
            "not bundled -> db_create_roles_not_builtin": await CheckDBConfig(BuildSetupConfigs({ db: { ...builtinDb, host: "elsewhere" }, app: {} }).db),
            "not split -> db_create_roles_need_separate_user": await CheckDBConfig(BuildSetupConfigs({ db: { ...builtinDb, user: "kazamap", system_role: undefined }, app: {} }).db),
        }
    } finally {
        console.error = consoleError
    }

    // ------------------------------------------------------------------ real DB (only inside the transaction)
    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    const errors: string[] = []
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
        await admin.query("BEGIN")
        const dataExisted = (await admin.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'data'")).rowCount
        if (dataExisted) { throw new Error("the golden DB already has a schema named data") }
        await admin.query(`CREATE ROLE ${APP} LOGIN`)
        await admin.query(`CREATE ROLE ${TILE} LOGIN`)
        await admin.query(`CREATE SCHEMA ${CACHE}`)
        const specs = [{ pg_role: `${P}viewer`, access: "read" as const }, { pg_role: `${P}editor`, access: "write" as const }]
        const roles = { [`${P}viewer`]: { user: `${P}viewer_login`, password: "golden-scr-viewer-1" }, [`${P}editor`]: { user: `${P}editor_login`, password: "golden-scr-editor-1" } }
        const names = [`${P}viewer`, `${P}viewer_login`, `${P}editor`, `${P}editor_login`]
        const pg16 = Number((await admin.query("SELECT current_setting('server_version_num') AS v")).rows[0].v) >= 160000

        const shape = async () => ({
            roles: (await admin.query(`
                SELECT r.rolname AS name, r.rolcanlogin AS login, r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls AS privileged,
                       ARRAY(SELECT pg_get_userbyid(m.roleid)::text FROM pg_auth_members m WHERE m.member = r.oid ORDER BY 1) AS memberships
                  FROM pg_roles r WHERE r.rolname = ANY ($1) ORDER BY 1`, [names])).rows,
            app_memberships: (await admin.query(`
                SELECT pg_get_userbyid(m.roleid)::text AS role${pg16 ? ", m.inherit_option AS inherit, m.set_option AS set" : ""}
                  FROM pg_auth_members m WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1) ORDER BY 1`, [APP])).rows,
            data_owner: (await admin.query("SELECT pg_get_userbyid(nspowner)::text = $1 AS is_admin FROM pg_namespace WHERE nspname = 'data'", [SU_USER])).rows[0],
            data_privileges: (await admin.query(`
                SELECT x AS role, has_schema_privilege(x, 'data', 'USAGE') AS usage, has_schema_privilege(x, 'data', 'CREATE') AS create
                  FROM unnest($1::text[]) x ORDER BY 1`, [[...names, APP]])).rows,
            default_acl: (await admin.query(`
                SELECT pg_get_userbyid(d.defaclrole)::text AS for_role, d.defaclobjtype AS type, d.defaclacl::text AS acl
                  FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE n.nspname = 'data' ORDER BY 1`)).rows,
        })
        const verifier = async (role: string) => (await admin.query("SELECT rolpassword FROM pg_authid WHERE rolname = $1", [role])).rows[0]?.rolpassword as string
        const problems = () => RoleLoginProblems(specs.map(s => ({ pgRole: s.pg_role, user: roles[s.pg_role].user })), { systemSchema: "kazamap", client: admin, connectionUser: APP })

        const first = await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles })
        const firstVerifier = await verifier(`${P}viewer_login`)
        const firstShape = await shape()
        out["07 PrepareStrictRoles (first time)"] = {
            result: first,
            ...firstShape,
            "the login role's password is a SCRAM verifier": firstVerifier?.startsWith("SCRAM-SHA-256$") ?? false,
            "RoleLoginProblems": await problems(),
        }

        const retry = await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles: { ...roles, [`${P}viewer`]: { ...roles[`${P}viewer`], password: "golden-scr-viewer-2" } } })
        out["08 retry (the same name already exists)"] = {
            result: retry,
            "the login role's password changes": (await verifier(`${P}viewer_login`)) !== firstVerifier,
            "same shape": JSON.stringify(await shape()) === JSON.stringify(firstShape),
        }

        await admin.query("SAVEPOINT conflict")
        await admin.query(`CREATE ROLE ${EXTRA} NOLOGIN`)
        await admin.query(`GRANT ${EXTRA} TO ${P}editor_login`)
        out["09 the login role has another membership"] = {
            "retry -> DB_CREATE_ROLE_CONFLICT": await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles }),
            "RoleLoginProblems": await problems(),
        }
        await admin.query("ROLLBACK TO SAVEPOINT conflict")

        await admin.query("SAVEPOINT conflict2")
        await admin.query(`ALTER ROLE ${P}viewer LOGIN`)
        out["10 pg_role has LOGIN -> DB_CREATE_ROLE_CONFLICT"] = await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles })
        await admin.query("ROLLBACK TO SAVEPOINT conflict2")

        await admin.query("SAVEPOINT owner")
        await admin.query(`ALTER SCHEMA data OWNER TO ${APP}`)
        out["11 owner of data is not the admin user -> db_schema_owner_mismatch"] = await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles })
        await admin.query("ROLLBACK TO SAVEPOINT owner")

        out["12 non-ASCII password -> invalid_parameter"] = await PrepareStrictRoles(admin, specs, { user: APP, adminUser: SU_USER, roles: { ...roles, [`${P}viewer`]: { user: `${P}viewer_login`, password: "パスワード" } } })

        for (const sql of CacheGrantSql(specs, { cacheSchema: CACHE, tileUser: TILE, apiUser: APP, pg16 })) { await admin.query(sql) }
        out["13 GRANT on the cache schema (tile-server is a different user)"] = {
            privileges: (await admin.query(`
                SELECT x AS role, has_schema_privilege(x, $2, 'USAGE') AS usage, has_schema_privilege(x, $2, 'CREATE') AS create
                  FROM unnest($1::text[]) x ORDER BY 1`, [[...names, TILE], CACHE])).rows,
            tile_memberships: (await admin.query(`
                SELECT pg_get_userbyid(m.roleid)::text AS role${pg16 ? ", m.inherit_option AS inherit, m.set_option AS set" : ""}
                  FROM pg_auth_members m WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1) ORDER BY 1`, [TILE])).rows,
            "RoleLoginProblems (even with the tile-server user added)": await problems(),
        }

        // the previous run (07 to 13) failed after COMMITting the DB initialization, and is retried with a changed roles table.
        // Change editor to read and remove viewer -> the previous run's CREATE on data, default privileges, and viewer's privileges and memberships do not remain (the viewer role itself stays)
        UseTileServerSchemas(`${P}tile_system`, CACHE)
        const retrySpecs = [{ pg_role: `${P}editor`, access: "read" as const }]
        const changed = await PrepareStrictRoles(admin, retrySpecs, { user: APP, adminUser: SU_USER, roles: { [`${P}editor`]: roles[`${P}editor`] } })
        const changedShape = await shape()
        out["13b table changed on retry (editor to read, viewer removed)"] = {
            result: changed,
            roles: changedShape.roles,
            app_memberships: changedShape.app_memberships,
            data_privileges: changedShape.data_privileges,
            default_acl: changedShape.default_acl,
            cache_privileges: (await admin.query(`
                SELECT x AS role, has_schema_privilege(x, $2, 'USAGE') AS usage, has_schema_privilege(x, $2, 'CREATE') AS create
                  FROM unnest($1::text[]) x ORDER BY 1`, [[`${P}viewer`, `${P}editor`], CACHE])).rows,
            tile_memberships: (await admin.query(`
                SELECT pg_get_userbyid(m.roleid)::text AS role FROM pg_auth_members m
                 WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = $1) ORDER BY 1`, [TILE])).rows,
        }
    } finally {
        try { await admin.query("ROLLBACK") } catch { /* noop */ }
        await admin.end()
        console.error = consoleError
    }
    // Do not log the password
    out["14 no password appears in the logs"] = !errors.some(e => /golden-scr-(viewer|editor)-\d/.test(e))
    out["15 logs (code locations only)"] = errors.map(e => e.split(" ").slice(0, 2).join(" "))

    compareGolden(GOLDEN_PATH, out)
}

run().catch(e => { console.error(e); process.exit(1) })
