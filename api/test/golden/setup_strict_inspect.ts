// Golden test for the role inspection when an existing DB is used in strict mode. **It inspects roles and builds GRANT SQL, so a human review is expected.**
//
// - strict of InspectDB (POST /setup/inspect_db): whether each login connection connects, whether the roles exist, whether the login role is a member of the pg_role,
//   whether the app user and the tile-server connection user can SET ROLE to the pg_role, whether the pg_role has USAGE and CREATE on the cache schema,
//   the extra-membership check (RoleLoginProblems; looks at the app user as the kazamap connection user), and the SQL of missing GRANTs
// - Running the GRANTs that were produced with the admin user leaves only roles that do not exist (to run after creating them). The extra-membership problem (other memberships) is not removed by GRANT
// - Does not return strict when it does not apply (create_roles present = bundled or simple). When the tile-server is the same as the app user, the tile fields are null and no GRANT is produced
// - The password does not appear in logs
//
//   cd api && npx tsx test/golden/setup_strict_inspect.ts
//
// Needs: names starting with golden_sci_ (dropped before and after): app user, tile-server user, pg_role and login role, cache schema.
// It connects with the login connections, so roles are created outside the transaction. CONFIG_DIR is a temp directory

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import pg from "pg"
import { compareGolden, SUPERUSER_URL } from "./common"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const GOLDEN_PATH = path.join(HERE, "setup_strict_inspect.golden.json")

const P = "golden_sci_"
const APP = `${P}app`
const TILE = `${P}tile`
const EXTRA = `${P}extra`
const VIEWER = `${P}viewer`
const EDITOR = `${P}editor`
const LOST = `${P}lost`
const MISSING = `${P}missing`
const login = (r: string) => `${r}_login`
const CACHE = `${P}tile_cache`
const PASSWORD = "golden-sci-login-pass-1"
const WRONG = "golden-sci-wrong-pass-2"

const su = new URL(SUPERUSER_URL)
const SU_USER = decodeURIComponent(su.username)
const SU_PASSWORD = decodeURIComponent(su.password)
const conn = { host: su.hostname, port: Number(su.port || 5432), database: decodeURIComponent(su.pathname.slice(1)) }

const tmp = mkdtempSync(path.join(tmpdir(), "kazamap-golden-sci-"))
process.env.CONFIG_DIR = tmp
for (const k of ["KZ_CONFIG_KEY", "KZ_CONFIG_KEY_PREVIOUS", "KZ_CONFIG_KEY_AUTOGEN", "BUILTIN_DB_INTERNAL_URL"]) { delete process.env[k] }
// The cache schema is <tile-server system schema>_cache (TileCacheSchema)
process.env.TILE_SERVER_SYSTEM_SCHEMA = `${P}tile`

const { InspectDB } = await import("@src/manager/setup/inspect_db")

const roles = {
    [VIEWER]: { user: login(VIEWER), password: PASSWORD },
    [EDITOR]: { user: login(EDITOR), password: PASSWORD },
    [LOST]: { user: login(LOST), password: WRONG },
    [MISSING]: { user: login(MISSING), password: PASSWORD },
}
const db = {
    ...conn, user: APP, password: "unused", su_user: SU_USER, su_password: SU_PASSWORD, system_schema: `${P}kz`,
    sql_mode: "strict", roles,
}

const run = async () => {
    const out: Record<string, unknown> = {}
    const admin = new pg.Client({ connectionString: SUPERUSER_URL })
    await admin.connect()
    const pg16 = Number((await admin.query("SELECT pg_catalog.current_setting('server_version_num') AS v")).rows[0].v) >= 160000
    const all = [login(VIEWER), login(EDITOR), login(LOST), login(MISSING), VIEWER, EDITOR, LOST, MISSING, EXTRA, APP, TILE]
    const cleanup = async () => {
        await admin.query(`DROP SCHEMA IF EXISTS ${pg.escapeIdentifier(CACHE)} CASCADE`)
        for (const role of all) {
            if ((await admin.query("SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1", [role])).rowCount) {
                await admin.query(`DROP OWNED BY ${pg.escapeIdentifier(role)}`)
                await admin.query(`DROP ROLE ${pg.escapeIdentifier(role)}`)
            }
        }
    }

    const logs: string[] = []
    const original = { warn: console.warn, error: console.error }
    const capture = (...args: unknown[]) => { logs.push(args.map(a => String(a instanceof Error ? a.message : typeof a === "object" ? JSON.stringify(a) : a)).join(" ")) }

    await cleanup()
    try {
        // App user and tile-server user (NOLOGIN since they are not connected)
        for (const r of [APP, TILE, EXTRA]) { await admin.query(`CREATE ROLE ${r} NOLOGIN`) }
        // viewer: as expected (the app user is a member and has cache privileges)
        await admin.query(`CREATE ROLE ${VIEWER} NOLOGIN`)
        await admin.query(`CREATE ROLE ${login(VIEWER)} LOGIN PASSWORD '${PASSWORD}' IN ROLE ${VIEWER}`)
        await admin.query(`GRANT ${VIEWER} TO ${APP}${pg16 ? " WITH INHERIT FALSE, SET TRUE" : ""}`)
        // editor: the login role is a member of another role (extra); the app user is not a member
        await admin.query(`CREATE ROLE ${EDITOR} NOLOGIN`)
        await admin.query(`CREATE ROLE ${login(EDITOR)} LOGIN PASSWORD '${PASSWORD}' IN ROLE ${EDITOR}, ${EXTRA}`)
        // lost: the login role is not a member of the pg_role; wrong password
        await admin.query(`CREATE ROLE ${LOST} NOLOGIN`)
        await admin.query(`CREATE ROLE ${login(LOST)} LOGIN PASSWORD '${PASSWORD}'`)
        // missing: the role does not exist
        await admin.query(`CREATE SCHEMA ${CACHE}`)
        await admin.query(`GRANT USAGE, CREATE ON SCHEMA ${CACHE} TO ${VIEWER}`)

        console.warn = capture
        console.error = capture

        const inspect = async (config: Record<string, unknown>, tileUser?: string, tileDb?: Record<string, unknown>) => {
            const r = await InspectDB(config, { tileDb: tileDb ?? (tileUser ? { user: tileUser } : undefined) })
            return typeof r === "string" ? r : r.strict ?? null
        }

        out["00 PG16 and later (GRANT with WITH INHERIT FALSE, SET TRUE)"] = pg16
        const first = await inspect(db, TILE)
        out["01 existing DB, strict (tile-server is a different user)"] = first
        out["02 when it does not apply -> no strict"] = {
            "has create_roles (bundled)": await inspect({ ...db, create_roles: [{ pg_role: "viewer", access: "read" }] }, TILE),
            "simple": await inspect({ ...db, sql_mode: undefined, roles: undefined }, TILE),
            "malformed roles": await inspect({ ...db, roles: { [VIEWER]: { pasword: "x" } } }, TILE),
        }
        const same = await inspect(db, APP)
        out["03 tile-server is the same as the app user -> tile field is null and no GRANT is emitted"] = typeof same === "object" && same
            ? { tile_member: same.roles.map(r => r.tile_member), tile_grants: same.grants.filter(g => g.includes(TILE)) }
            : same

        // Run the GRANTs that were produced (except for roles that do not exist = to run after creating them)
        const grants = typeof first === "object" && first ? first.grants : []
        const runnable = grants.filter(g => !g.includes(MISSING))
        for (const g of runnable) { await admin.query(g) }
        const after = await inspect(db, TILE)
        out["04 after running the emitted GRANTs"] = {
            ran: runnable,
            grants: typeof after === "object" && after ? after.grants : after,
            roles: typeof after === "object" && after ? after.roles : after,
            problems: typeof after === "object" && after ? after.problems : after,
        }

        // Destination of the tile-server's db: for a different DB, the tile-server connection user and cache schema are not inspected (no GRANT either).
        // For the same DB with system_schema written, that name + _cache is inspected
        const tileView = (r: Awaited<ReturnType<typeof inspect>>) => typeof r === "object" && r
            ? { tile_member: r.roles.map(x => x.tile_member), cache: r.roles.map(x => x.cache), cache_schema: r.cache_schema, tile_or_cache_grants: r.grants.filter(g => g.includes(TILE) || g.includes("SCHEMA")) }
            : r
        out["07 connection target of the tile-server db"] = {
            "different host -> not inspected": tileView(await inspect(db, undefined, { host: "tile-db.invalid", database: conn.database, user: TILE })),
            "different database in the same cluster -> not inspected": tileView(await inspect(db, undefined, { host: conn.host, port: conn.port, database: `${conn.database}_other`, user: TILE })),
            "same DB (target written) -> inspected": tileView(await inspect(db, undefined, { host: conn.host, port: conn.port, database: conn.database, user: TILE })),
            "same DB with system_schema written -> the _cache of that name": tileView(await inspect(db, undefined, { user: TILE, system_schema: `${P}other_tile` })),
        }

        console.warn = original.warn
        console.error = original.error
        out["05 no password appears in the logs"] = !logs.some(l => l.includes(PASSWORD) || l.includes(WRONG) || l.includes(SU_PASSWORD))
        out["06 logs (login role that cannot connect)"] = logs.filter(l => l.includes("cannot connect with the login role")).map(l => l.replace(/"}.*$/, "\"}")).sort()
    } finally {
        console.warn = original.warn
        console.error = original.error
        await cleanup()
        await admin.end()
        rmSync(tmp, { recursive: true, force: true })
    }

    compareGolden(GOLDEN_PATH, out)
}

run().catch(e => { console.error(e); process.exit(1) })
