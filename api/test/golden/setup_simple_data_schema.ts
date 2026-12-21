// Golden test for the data schema in simple mode with the admin user and app user split.
// **It checks schema creation, GRANT and REVOKE, so a human review is expected.**
//
// - WillGrantSimpleDataSchema (shared/setup/simple_data_schema.ts): only for split simple mode. Always for the bundled DB; an existing DB does not run it with grant_data_schema: false.
//   Not attached in strict mode (sql_mode: strict, create_roles)
// - SimpleDataSchemaSql: the SQL to run (the same as what is shown on the existing-DB screen)
// - BuildSetupConfigs: when attached, import.default_schema of app.yaml becomes data (kept as is when written)
// - Real DB (GOLDEN_SUPERUSER_URL; runs in one transaction and ROLLBACKs at the end, so the roles and schema data do not remain):
//   after PrepareSimpleDataSchema the app user can create tables in data (not in public: PG15 or later). A retry passes and the shape is the same.
//   Retrying the bundled DB removes the other roles' privileges from the previous run. data owned by someone other than the admin user is db_data_schema_owner_mismatch.
//   Switching to strict: SchemasGrantedTo returns data, and StrictSwitchSql REVOKEs from the app user
//
//   cd api && npx tsx test/golden/setup_simple_data_schema.ts
//
// Needs: roles starting with golden_sds_ (only inside the transaction). CONFIG_DIR is a temp directory

import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_simple_data_schema.golden.json")

const P = "golden_sds_"
const APP = `${P}app`
const OTHER = `${P}other`

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-sds-"))
process.env.CONFIG_DIR = tmp
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN"]) { delete process.env[k] }
// A destination treated as the bundled DB (IsBuiltinDb looks at the env and at whether the destination and admin user are the same)
process.env.BUILTIN_DB_INTERNAL_URL = "postgres://kazamap:kazamap_init@db:5432/kazamap"

const { SimpleDataSchemaSql, WillGrantSimpleDataSchema } = await import("kazamap-shared/setup/simple_data_schema")
const { DEFAULT_CREATE_ROLES } = await import("kazamap-shared/setup/create_roles")
const { BuildSetupConfigs } = await import("@src/manager/setup")
const { PrepareSimpleDataSchema } = await import("@src/manager/setup/db")
const { SchemasGrantedTo, StrictSwitchSql } = await import("@src/manager/setup/strict_switch")
const { UseTileServerSchemas } = await import("@src/manager/tile_schemas")

// ------------------------------------------------------------------ shapes (no DB)

const builtin = { host: "db", port: 5432, database: "kazamap", user: "kazamap_app", su_user: "kazamap", su_password: "kazamap_init", system_schema: "kazamap", system_role: "kazamap_owner" }
const external = { ...builtin, host: "rds.example", su_user: "postgres", su_password: "x", system_schema: "kazamap_abc123", system_role: undefined }
const willCases: [string, Record<string, unknown>, boolean][] = [
    ["bundled, split, simple -> true", builtin, true],
    ["bundled, even with grant_data_schema: false -> true (always for bundled)", { ...builtin, grant_data_schema: false }, true],
    ["bundled, not split -> false", { ...builtin, user: "kazamap", system_role: undefined }, true],
    ["bundled, strict (create_roles) -> false", { ...builtin, sql_mode: "strict", create_roles: DEFAULT_CREATE_ROLES }, true],
    ["existing, split, simple -> true (on by default)", external, false],
    ["existing, grant_data_schema: true -> true", { ...external, grant_data_schema: true }, false],
    ["existing, grant_data_schema: false -> false", { ...external, grant_data_schema: false }, false],
    ["existing, strict (roles) -> false", { ...external, sql_mode: "strict", roles: { viewer: { user: "viewer_login", password: "p" } } }, false],
    ["existing, not split -> false", { ...external, user: "postgres" }, false],
    ["no su_user -> false", { ...external, su_user: undefined }, false],
]

const run = async () => {
    const out: Record<string, unknown> = {}
    out["01 WillGrantSimpleDataSchema"] = willCases.map(([label, db, b]) => ({ label, result: WillGrantSimpleDataSchema(db, b) }))
    out["02 SimpleDataSchemaSql"] = {
        "plain": SimpleDataSchemaSql({ user: "kazamap_app", adminUser: "kazamap" }),
        "name containing a quote": SimpleDataSchemaSql({ user: "app\"user", adminUser: "Admin" }),
    }
    const importOf = (db: Record<string, unknown>, app: Record<string, unknown> = {}) => BuildSetupConfigs({ db, app }).app.import ?? null
    out["03 app.import of BuildSetupConfigs"] = {
        "bundled, split, simple -> data": importOf(builtin),
        "bundled, not split -> not written": importOf({ ...builtin, user: "kazamap", system_role: undefined }),
        "existing, split, simple -> data": importOf(external),
        "existing, grant_data_schema: false -> not written": importOf({ ...external, grant_data_schema: false }),
        "bundled, strict (create_roles) -> data (as in strict setup)": importOf({ ...builtin, sql_mode: "strict", create_roles: DEFAULT_CREATE_ROLES }),
        "an existing import.default_schema is kept": importOf(builtin, { import: { default_schema: "mine" } }),
        "other keys of import are kept": importOf(builtin, { import: { max_rows: 10 } }),
    }

    // ------------------------------------------------------------------ real DB (only inside the transaction)
    UseTileServerSchemas(`${P}tile_system`, `${P}tile_cache`)
    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    const consoleError = console.error
    const errors: string[] = []
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")) }
    try {
        await admin.query("BEGIN")
        const dataExisted = (await admin.query("SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'data'")).rowCount
        if (dataExisted) { throw new Error("the golden DB already has a schema named data") }
        await admin.query(`CREATE ROLE ${APP} LOGIN`)
        await admin.query(`CREATE ROLE ${OTHER} NOLOGIN`)
        const pg15 = Number((await admin.query("SELECT current_setting('server_version_num') AS v")).rows[0].v) >= 150000

        const shape = async () => ({
            data_owner_is_admin: (await admin.query("SELECT pg_get_userbyid(nspowner)::text = $1 AS v FROM pg_namespace WHERE nspname = 'data'", [SU_USER])).rows[0]?.v ?? null,
            privileges: (await admin.query(`
                SELECT x AS role, has_schema_privilege(x, 'data', 'USAGE') AS data_usage, has_schema_privilege(x, 'data', 'CREATE') AS data_create
                  FROM unnest($1::text[]) x ORDER BY 1`, [[APP, OTHER]])).rows,
            default_acl: (await admin.query(`
                SELECT count(*)::int AS n FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace WHERE n.nspname = 'data'`)).rows[0].n,
        })
        /** Tries to create tables in data and public as the app user. */
        const tryCreate = async () => {
            const result: Record<string, string> = {}
            for (const schema of ["data", "public"]) {
                await admin.query("SAVEPOINT try_create")
                try {
                    await admin.query(`SET LOCAL ROLE ${APP}`)
                    await admin.query(`CREATE TABLE ${schema}.${P}t (id int)`)
                    result[schema] = "created"
                } catch (e) {
                    result[schema] = (e as Error).message.replace(/"/g, "'")
                }
                await admin.query("ROLLBACK TO SAVEPOINT try_create")
            }
            return result
        }

        out["04 before preparation"] = { "the app user creates a table (also not allowed in public on PG15 and later)": pg15 ? await tryCreate() : "PG14 and earlier (PUBLIC can CREATE in public)" }

        const first = await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: false })
        const firstShape = await shape()
        out["05 PrepareSimpleDataSchema (existing DB, first time)"] = { result: first, ...firstShape, "the app user creates a table": await tryCreate() }

        const retry = await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: false })
        out["06 retry (existing DB)"] = { result: retry, "same shape": JSON.stringify(await shape()) === JSON.stringify(firstShape) }

        // An existing DB does not remove the previous run's or the DBA's privileges. The bundled DB removes other roles' privileges and default privileges from the previous run (e.g. strict had been chosen)
        await admin.query(`GRANT USAGE, CREATE ON SCHEMA data TO ${OTHER}`)
        await admin.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${OTHER} IN SCHEMA data GRANT SELECT ON TABLES TO ${APP}`)
        await admin.query(`SAVEPOINT keep`)
        out["07 other roles have privileges"] = {
            "existing DB -> kept": { result: await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: false }), ...await shape() },
        }
        await admin.query("ROLLBACK TO SAVEPOINT keep")
        ;(out["07 other roles have privileges"] as Record<string, unknown>)["bundled DB -> revoked and granted only to the app user again"] = {
            result: await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: true }), ...await shape(),
        }

        await admin.query("SAVEPOINT owner")
        await admin.query(`ALTER SCHEMA data OWNER TO ${OTHER}`)
        out["08 owner of data is not the admin user -> db_data_schema_owner_mismatch"] = {
            "existing DB": await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: false }),
            "bundled DB": await PrepareSimpleDataSchema(admin, { user: APP, adminUser: SU_USER, builtin: true }),
        }
        await admin.query("ROLLBACK TO SAVEPOINT owner")

        // Switching to strict: removes the schema privileges attached directly to the app user
        const granted = await SchemasGrantedTo(admin, APP)
        const revokes = granted.filter(n => !["kazamap", `${P}tile_system`, `${P}tile_cache`].includes(n))
        const plan = {
            dbKind: "builtin_separated", current: { system_schema: "kazamap" }, cacheTables: [], specs: [], appUser: APP, pg16: true, pg17: true,
            dataSchemas: [], resaveRole: "editor", roleNames: [], access: () => "none", tileSameDb: false, appUserSchemaRevokes: revokes,
        } as unknown as Parameters<typeof StrictSwitchSql>[0]
        const sql = StrictSwitchSql(plan, "'<password>'", () => "'<password>'")
        for (const s of sql) { await admin.query(s) }
        out["09 switch to strict"] = {
            "SchemasGrantedTo": granted,
            "StrictSwitchSql (without roles or data)": sql,
            "after running": await shape(),
            "SchemasGrantedTo after running": await SchemasGrantedTo(admin, APP),
        }
    } finally {
        try { await admin.query("ROLLBACK") } catch { /* noop */ }
        await admin.end()
        console.error = consoleError
    }
    out["10 logs (code locations only)"] = errors.map(e => e.split(" ").slice(0, 2).join(" "))

    compareGolden(GOLDEN_PATH, out)
}

run().catch(e => { console.error(e); process.exit(1) })
