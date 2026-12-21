// Golden test for retrying the first-time setup.
// Runs against the real DB (GOLDEN_SUPERUSER_URL). Roles are cluster-wide, so names start with golden_rt_ and are dropped before and after.
//
// - WidestFirstAdminRole: the first candidate role that can CREATE in the default import schema (import.default_schema in app.yaml, public if absent).
//   undefined when none applies, there is no role, or no candidate (the caller uses the first role)
// - TestDBConfigConnections: for the bundled DB (BUILTIN_DB_INTERNAL_URL, same destination and admin user), when the split app user already exists
//   and cannot connect with the given password, it passes unless it is a superuser, with userPasswordWillBeReset. Not bundled or superuser: DB_CONNECT_ERROR as before.
//   When it does not exist: userWillBeCreated as before; true if it can connect
// - Forget: even if db.yaml is deleted and rewritten, the previously read value stays until Forget. After Forget the new db.yaml is read
// - Name collisions of CreateRolesOf: the roles to create must not use the tile-server's owner role (api owner role + _tile), the tile-server schema,
//   or the cache schema names (db_create_roles_name_conflict)
// - Names of an explicit tile-server db: on the same cluster it must not collide with the connection user, admin user or owner role; on the same DB it must not collide with
//   the schema or cache schema either (TileNamesConflictWithCreateRoles; CheckTileServerConfig gives db_create_roles_name_conflict)
//
//   cd api && npx tsx test/golden/setup_retry.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import { unlinkSync, writeFileSync } from "node:fs"
import * as yaml from "js-yaml"
import pg from "pg"
import _ from "ansuko"
import { SUPERUSER_URL, compareGolden, setupConfig } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_retry.golden.json")

const P = "golden_rt_"
const DATA = `${P}data`
const OLD_PASSWORD = "OldPassword123"
const NEW_PASSWORD = "NewPassword4567"

setupConfig({ import: { default_schema: DATA } })
const configDir = process.env.CONFIG_DIR!

const { WidestFirstAdminRole } = await import("@src/manager/first_admin")
const { TestDBConfigConnections } = await import("@src/manager/setup/db")
const { Forget, GetConnectionUser, One, Close } = await import("kazamap-shared/helpers/db")
const { Delete: DeleteConfig, Reload: ReloadConfig } = await import("kazamap-shared/helpers/config")
const { CreateRolesOf, ExpandCreateRoles } = await import("@src/manager/setup/db")
const { EffectiveOwnerRole } = await import("kazamap-shared/setup/owner_role")
const { EnvTileSystemSchema } = await import("@src/manager/tile_schemas")
const { TileCacheSchemaName } = await import("kazamap-shared/helpers/schema_acl")
const { CheckTileServerConfig, TileNamesConflictWithCreateRoles } = await import("@src/manager/setup/tile_server")

const su = new URL(SUPERUSER_URL)
const target = {
    host: su.hostname,
    port: Number(su.port || 5432),
    database: su.pathname.slice(1),
    su_user: decodeURIComponent(su.username),
    su_password: decodeURIComponent(su.password),
    system_schema: `${P}kz`,
}

const ROLES = ["viewer", "editor", "app", "super"].map(r => `${P}${r}`)

const fixture = async (admin: pg.Client) => {
    const id = pg.escapeIdentifier
    await cleanup(admin)
    await admin.query(`CREATE ROLE ${id(`${P}viewer`)} NOLOGIN`)
    await admin.query(`CREATE ROLE ${id(`${P}editor`)} NOLOGIN`)
    await admin.query(`CREATE SCHEMA ${id(DATA)}`)
    await admin.query(`GRANT USAGE ON SCHEMA ${id(DATA)} TO ${id(`${P}viewer`)}`)
    await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${id(DATA)} TO ${id(`${P}editor`)}`)
    await admin.query(`CREATE ROLE ${id(`${P}app`)} LOGIN PASSWORD ${pg.escapeLiteral(OLD_PASSWORD)}`)
    await admin.query(`CREATE ROLE ${id(`${P}super`)} LOGIN SUPERUSER PASSWORD ${pg.escapeLiteral(OLD_PASSWORD)}`)
}

const cleanup = async (admin: pg.Client) => {
    await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(DATA)} CASCADE`)
    for (const r of ROLES) { await admin.query(`DROP ROLE IF EXISTS ${pg.escapeIdentifier(r)}`) }
}

/** Writes app.yaml and reads it again (WidestFirstAdminRole looks at import.default_schema of GetConfig("app")). */
const writeApp = (app: Record<string, unknown>) => {
    writeFileSync(path.join(configDir, "app.yaml"), yaml.dump(app))
    ReloadConfig("app")
}

const widest = async () => {
    const v = `${P}viewer`, e = `${P}editor`
    const cases: [string, string[] | null][] = [
        ["viewer, editor (editor can CREATE)", [v, e]],
        ["editor, viewer (order does not matter)", [e, v]],
        ["viewer only (none can CREATE)", [v]],
        ["a missing role first (skipped)", [`${P}none`, e]],
        ["no candidates", []],
        ["no candidates (simple mode)", null],
    ]
    const result: Record<string, unknown> = {}
    for (const [name, roles] of cases) { result[name] = (await WidestFirstAdminRole(roles)) ?? null }
    // The default schema is public (import.default_schema not written; the default for an existing DB): since PG15 only the owner can CREATE in public
    writeApp({})
    result["default schema is public"] = (await WidestFirstAdminRole([v, e])) ?? null
    // No default schema
    writeApp({ import: { default_schema: `${P}missing` } })
    result["no default schema"] = (await WidestFirstAdminRole([v, e])) ?? null
    writeApp({ import: { default_schema: DATA } })
    return result
}

const connections = async () => {
    const run = async (builtin: boolean, user: string, password: string) => {
        const saved = process.env.BUILTIN_DB_INTERNAL_URL
        if (builtin) { process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL } else { delete process.env.BUILTIN_DB_INTERNAL_URL }
        try {
            return await TestDBConfigConnections({ ...target, user, password })
        } finally {
            if (saved === undefined) { delete process.env.BUILTIN_DB_INTERNAL_URL } else { process.env.BUILTIN_DB_INTERNAL_URL = saved }
        }
    }
    return {
        "bundled, leftover app user, new password (re-granted)": await run(true, `${P}app`, NEW_PASSWORD),
        "bundled, leftover app user, previous password (connects)": await run(true, `${P}app`, OLD_PASSWORD),
        "bundled, leftover user is a superuser (stops)": await run(true, `${P}super`, NEW_PASSWORD),
        "bundled, no app user (created)": await run(true, `${P}missing`, NEW_PASSWORD),
        "not bundled, leftover app user (stops as before)": await run(false, `${P}app`, NEW_PASSWORD),
    }
}

const reserved = () => {
    const saved = process.env.BUILTIN_DB_INTERNAL_URL
    process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL
    try {
        const base = { ...target, user: `${P}app`, password: NEW_PASSWORD, sql_mode: "strict" }
        const of = (pgRole: string) => CreateRolesOf(ExpandCreateRoles({ ...base, create_roles: [{ pg_role: pgRole, access: "read" }] }))
        const tileRole = `${EffectiveOwnerRole(base, "public")}_tile`
        const tileSchema = EnvTileSystemSchema()
        const ok = of(`${P}reader`)
        return {
            "tile-server's owner role": { name: tileRole, result: of(tileRole) },
            "tile-server's schema": { name: tileSchema, result: of(tileSchema) },
            "tile-server's cache schema": { name: TileCacheSchemaName(tileSchema), result: of(TileCacheSchemaName(tileSchema)) },
            "non-overlapping names (created)": Array.isArray(ok) ? ok : ok ?? null,
        }
    } finally {
        if (saved === undefined) { delete process.env.BUILTIN_DB_INTERNAL_URL } else { process.env.BUILTIN_DB_INTERNAL_URL = saved }
    }
}

const explicitTile = async () => {
    const saved = { builtin: process.env.BUILTIN_DB_INTERNAL_URL, tile: process.env.TILE_SERVER_INTERNAL_URL }
    process.env.BUILTIN_DB_INTERNAL_URL = SUPERUSER_URL
    process.env.TILE_SERVER_INTERNAL_URL = "http://golden-rt-tile.invalid:3030"
    try {
        const base = { ...target, user: `${P}app`, password: NEW_PASSWORD, sql_mode: "strict" }
        const apiOf = (pgRole: string) => ExpandCreateRoles({ ...base, create_roles: [{ pg_role: pgRole, access: "read" }] })
        const apiDb = apiOf(`${P}maps`)
        // An explicit tile-server db (does not reuse the api's db)
        const tile = (over: Record<string, unknown>) => ({ ..._.omit(apiDb, ["system_schema", "create_roles"]), system_schema: `${P}tile`, ...over })
        const conflictWith = (pgRole: string, over: Record<string, unknown>) =>
            TileNamesConflictWithCreateRoles(apiOf(pgRole), tile(over))
        const conflict = (over: Record<string, unknown>) => conflictWith(`${P}maps`, over)
        return {
            "same DB, same name as the tile schema": conflict({ system_schema: `${P}maps` }),
            "same DB, same name as the tile cache schema": conflictWith(`${P}tile_cache`, {}),
            "different DB in the same cluster, same name as the tile owner role": conflict({ database: `${target.database}_other`, system_role: `${P}maps` }),
            "different DB in the same cluster, same name as the tile schema (schemas are per DB, so no overlap)": conflict({ database: `${target.database}_other`, system_schema: `${P}maps`, system_role: `${P}tile_owner` }),
            "same DB, login role and tile owner role have the same name": conflict({ system_role: `${P}maps_login` }),
            "different cluster, same name as the tile owner role": conflict({ host: "golden-rt-other.invalid", system_role: `${P}maps` }),
            "no overlap (created)": conflict({}),
            "verification stage (CheckTileServerConfig)": await CheckTileServerConfig({ db: tile({ system_schema: `${P}maps` }) }, { db: apiDb } as never),
        }
    } finally {
        for (const [key, value] of [["BUILTIN_DB_INTERNAL_URL", saved.builtin], ["TILE_SERVER_INTERNAL_URL", saved.tile]] as const) {
            if (value === undefined) { delete process.env[key] } else { process.env[key] = value }
        }
    }
}

const forget = async () => {
    const dbYaml = path.join(configDir, "db.yaml")
    const original = yaml.load((await import("node:fs")).readFileSync(dbYaml, "utf-8")) as Record<string, unknown>
    const before = GetConnectionUser()
    await One("SELECT 1")
    // Same as the setup rollback: delete db.yaml, and the next run writes different values
    DeleteConfig("db")
    writeFileSync(dbYaml, yaml.dump({ ...original, user: `${P}other` }))
    const stale = GetConnectionUser()
    Forget()
    const fresh = GetConnectionUser()
    // Restore, and connect even after Forget (the pool is rebuilt)
    DeleteConfig("db")
    writeFileSync(dbYaml, yaml.dump(original))
    Forget()
    const restored = GetConnectionUser()
    const query = await One("SELECT 1").then(v => Number(v) === 1).catch(e => String((e as Error)?.message))
    return { before, without_forget: stale, after_forget: fresh, restored, query_after_restore: query }
}

const run = async () => {
    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    const error = console.error
    // Silence the not-connected logs of the check stage (connections before creating / before resetting)
    console.error = () => {}
    try {
        await fixture(admin)
        const result = {
            widest: await widest(),
            connections: await connections(),
            reserved: reserved(),
            explicit_tile: await explicitTile(),
            forget: await forget(),
        }
        compareGolden(GOLDEN_PATH, result)
    } finally {
        console.error = error
        await Close().catch(() => undefined)
        try { await cleanup(admin) } catch (e) { console.error("[GOLDEN] cleanup", e) }
        await admin.end()
        try { unlinkSync(path.join(configDir, "app.yaml")) } catch { /* noop */ }
    }
}

run().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1) })
