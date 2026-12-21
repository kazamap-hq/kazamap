// Golden test for owner roles (PrepareOwnerRole in shared/helpers/owner_role.ts). Runs against the real DB (GOLDEN_SUPERUSER_URL).
//
// - Roles allowed as an owner: a freshly created role or an existing role with no belongings passes. A role with belongings outside the kazamap schema (tables in other schemas) or
//   privileges (SELECT on other tables, CONNECT to the database) gets db_owner_role_not_allowed
// - Reuse by the tile-server (adoptExistingOwner): passes when it owns an existing schema and its belongings are only inside that schema
// - Creating the app user: a password with characters other than printable ASCII is not created (no plain text is passed) -> db_owner_role_error
//
// Everything runs inside one transaction and each case returns to a SAVEPOINT. It ROLLBACKs at the end, so no role or schema remains
//
//   cd api && npx tsx test/golden/setup_owner_role.ts

import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"
import { PrepareOwnerRole } from "kazamap-shared/helpers/owner_role"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_owner_role.golden.json")

const P = "golden_or_"
const USER = `${P}app`
const SCHEMA = `${P}kz`

/** SQL that creates the preconditions (run before each case; roles are cluster-wide, so they are created only inside the transaction). */
const FIXTURE = [
    `CREATE ROLE ${P}app LOGIN`,
    `CREATE ROLE ${P}fresh NOLOGIN`,
    `CREATE ROLE ${P}hr_owner NOLOGIN`,
    `CREATE SCHEMA ${P}hr AUTHORIZATION ${P}hr_owner`,
    `CREATE TABLE ${P}hr.salary (x int)`,
    `ALTER TABLE ${P}hr.salary OWNER TO ${P}hr_owner`,
    `CREATE ROLE ${P}reader NOLOGIN`,
    `GRANT SELECT ON ${P}hr.salary TO ${P}reader`,
    `CREATE ROLE ${P}connect NOLOGIN`,
    `GRANT CONNECT ON DATABASE ${"$DB"} TO ${P}connect`,
    // Reuse by the tile-server: a role that has only an existing schema and the belongings inside it
    `CREATE ROLE ${P}tile_owner NOLOGIN`,
    `CREATE SCHEMA ${P}tile AUTHORIZATION ${P}tile_owner`,
    `SET ROLE ${P}tile_owner`,
    `CREATE TABLE ${P}tile.map_configs (x int)`,
    `CREATE SEQUENCE ${P}tile.s`,
    `CREATE FUNCTION ${P}tile.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`,
    `CREATE MATERIALIZED VIEW ${P}tile.mv AS SELECT 1 AS a`,
    `RESET ROLE`,
]

const cases: [string, Parameters<typeof PrepareOwnerRole>[1]][] = [
    ["missing role (created)", { role: `${P}new`, schema: SCHEMA, user: USER }],
    ["existing role that owns nothing", { role: `${P}fresh`, schema: SCHEMA, user: USER }],
    ["owner of tables in another schema", { role: `${P}hr_owner`, schema: SCHEMA, user: USER }],
    ["has SELECT on other tables", { role: `${P}reader`, schema: SCHEMA, user: USER }],
    ["has CONNECT on the database", { role: `${P}connect`, schema: SCHEMA, user: USER }],
    ["tile reuse (owns things only inside the schema)", { role: `${P}unused`, schema: `${P}tile`, user: USER, adoptExistingOwner: true }],
    ["makes tile's owner the owner of the api schema (owns things outside the schema)", { role: `${P}tile_owner`, schema: SCHEMA, user: USER }],
    ["creates the app user (ASCII)", { role: `${P}new2`, schema: `${P}kz2`, user: `${P}created`, createUserPassword: "Abc-123_xyz!" }],
    ["creates the app user (non-ASCII is not created)", { role: `${P}new3`, schema: `${P}kz3`, user: `${P}created2`, createUserPassword: "パスワード123456" }],
]

const run = async () => {
    const client = new pg.Client({ connectionString: SUPERUSER_URL })
    await client.connect()
    const db = (await client.query("SELECT current_database() AS db")).rows[0].db as string
    const result: Record<string, unknown> = {}
    // PrepareOwnerRole logs failures. Silenced here to keep the golden output readable
    const error = console.error
    console.error = () => {}
    try {
        await client.query("BEGIN")
        for (const sql of FIXTURE) { await client.query(sql.replace("$DB", pg.escapeIdentifier(db))) }
        for (const [name, options] of cases) {
            await client.query("SAVEPOINT c")
            const r = await PrepareOwnerRole(client, options)
            const created = options.createUserPassword
                ? (await client.query("SELECT rolcanlogin, rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1", [options.user]).catch(() => ({ rows: [] }))).rows[0] ?? null
                : undefined
            result[name] = { result: r, ...(created === undefined ? {} : { created_user: created }) }
            await client.query("ROLLBACK TO SAVEPOINT c")
        }
        // An extension installed only into the bundled DB (extraExtensions): pg_trgm is installed only when passed
        const trgm = async () => ((await client.query("SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_trgm'")).rowCount ?? 0) > 0
        await client.query("SAVEPOINT c")
        await client.query("DROP EXTENSION IF EXISTS pg_trgm")
        const plain = await PrepareOwnerRole(client, { role: `${P}ext1`, schema: `${P}ext1`, user: USER })
        const afterPlain = await trgm()
        const withExt = await PrepareOwnerRole(client, { role: `${P}ext2`, schema: `${P}ext2`, user: USER, extraExtensions: ["pg_trgm"] })
        result["extensions (not installed unless passed, installed when passed)"] = { plain: plain.ok, trgm_after_plain: afterPlain, with: withExt.ok, trgm_after_with: await trgm() }
        await client.query("ROLLBACK TO SAVEPOINT c")
        // Resetting the password of an existing app user (resetUserPassword; redoing the bundled DB): only when passed does it become a SCRAM verifier.
        // A superuser user is stopped, not reset
        const passwordOf = async (user: string) =>
            (await client.query("SELECT rolpassword FROM pg_catalog.pg_authid WHERE rolname = $1", [user])).rows[0]?.rolpassword ?? null
        const resetCase = async (user: string, reset: boolean) => {
            await client.query("SAVEPOINT c")
            const before = await passwordOf(user)
            const r = await PrepareOwnerRole(client, { role: `${P}rs`, schema: `${P}rs`, user, createUserPassword: "Reset-123_xyz!", resetUserPassword: reset })
            const after = await passwordOf(user)
            await client.query("ROLLBACK TO SAVEPOINT c")
            return { result: r, changed: before !== after, scram: typeof after === "string" && after.startsWith("SCRAM-SHA-256$") }
        }
        await client.query(`CREATE ROLE ${P}su_app LOGIN SUPERUSER`)
        result["existing app user (not re-granted)"] = await resetCase(USER, false)
        result["existing app user (re-granted)"] = await resetCase(USER, true)
        result["existing app user is a superuser (not re-granted, stops)"] = await resetCase(`${P}su_app`, true)
    } finally {
        console.error = error
        try { await client.query("ROLLBACK") } catch { /* noop */ }
        await client.end()
    }
    compareGolden(GOLDEN_PATH, result)
}

run().catch(e => { console.error(e); process.exit(1) })
