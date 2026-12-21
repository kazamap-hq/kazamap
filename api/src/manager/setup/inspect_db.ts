import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import pg from "pg"
import { First, Rows, GuardClientErrors } from "kazamap-shared/helpers/db"
import { CheckDbVersionAt } from "@src/migrate"
import { InspectDbResult } from "kazamap-shared/types/setup"
import { BuildSsl } from "./db"
import { TileCacheSchema, TileSystemSchema } from "@src/manager/tile_schemas"
import { InspectStrictRoles, type InspectTileDb } from "./inspect_strict"

// POST /setup/inspect_db. Connects as the admin user (su_user) and reads what the setup's db form needs to offer choices.
// Read only (creates nothing). Also reused to tell cases apart by the state of the target database when switching connections.
// SECURITY (SQL, identifiers): the catalog SQL and identifier handling here need human review.
// When changing: keep the session read only, search_path pg_catalog, pg_temp only, and every value a bind parameter.

/** Waits (ms). Kept short, like the connection test */
const CONNECT_TIMEOUT_MS = 5000
const STATEMENT_TIMEOUT_MS = 5000
/** Maximum number of candidates returned (keeps the response small on databases with many schemas) */
const MAX_CANDIDATES = 50

/** Markers of kazamap's (the API's) schema. db_versions also exists in tile-server's schema, so a table only the API creates is checked too */
const VERSION_TABLE = "db_versions"
const API_MARKER_TABLE = "tables_info"

/** Maximum number of schemas returned (the list of user schemas; keeps the response small) */
const MAX_SCHEMAS = 200
/** What is counted: tables, partitioned parents, views, materialized views and foreign tables (what can appear in the data list) */
const COUNTED_RELKINDS = ["r", "p", "v", "m", "f"]

/** Character sequences ExpandSchema expands (shared/helpers/db.ts) */
const EXPANDED_TOKEN = /\$T\{|\$\{(schema|prefix)\}/

/**
 * SECURITY (SQL, privileges): connects as the admin user and reads the catalog. "DB_SU_CONNECT_ERROR" if it cannot connect,
 * "invalid_parameter" if host etc. are missing. Without su_user it connects as the connection user (same as InitialDB).
 * tileDb is the db of the screen's tile_server section (used to check strict mode roles).
 */
export const InspectDB = async (config: AnyObject, options: { tileDb?: InspectTileDb } = {}): Promise<InspectDbResult | string> => {
    const user = _.valueOr(config.su_user, undefined) ?? config.user
    const password = config.su_user ? _.valueOr(config.su_password, undefined) : _.valueOr(config.password, undefined)
    if (!user || !config.host || !config.database) { return "invalid_parameter" }

    const client = GuardClientErrors(new pg.Client({
        host: config.host,
        port: _.toNumber(config.port) ?? 5432,
        database: config.database,
        user,
        password,
        ssl: BuildSsl(config.ssl),
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        statement_timeout: STATEMENT_TIMEOUT_MS,
    }), "inspect_db")
    try {
        await client.connect()
    } catch (e) {
        console.error("SETUP", "Inspect DB: connect error", e)
        return "DB_SU_CONNECT_ERROR"
    }

    try {
        // SECURITY (SQL): read only, so the session's transactions are made read only (the database rejects any accidental write)
        await client.query("SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY")
        // SECURITY (search_path hijacking): search_path is pg_catalog only so functions cannot be swapped. Even with pg_catalog implicitly first,
        // an exactly matching function in another schema (public.left(name, integer), public.count(oid), ...) would be chosen and run
        // with the admin user's privileges (happens on databases where anyone can CREATE in public). The SQL here uses only pg_catalog.
        await client.query("SET search_path = pg_catalog, pg_temp")

        // All values are bind parameters. rds_superuser exists only on RDS, so pg_has_role is called only when it exists (an unknown role name is an error)
        const info = await First(
            `SELECT
                current_setting('server_version') AS version,
                current_setting('server_version_num')::int AS version_num,
                (SELECT default_version FROM pg_catalog.pg_available_extensions WHERE name = 'postgis') AS postgis_available,
                (SELECT installed_version FROM pg_catalog.pg_available_extensions WHERE name = 'postgis') AS postgis_installed,
                r.rolname AS su_user,
                r.rolsuper AS superuser,
                CASE WHEN EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'rds_superuser')
                    THEN pg_catalog.pg_has_role(r.oid, 'rds_superuser', 'MEMBER') ELSE false END AS rds_superuser,
                r.rolcreaterole AS createrole,
                pg_catalog.has_database_privilege(current_database(), 'CREATE') AS create_on_database,
                (SELECT pg_catalog.has_schema_privilege('public', n.oid, 'CREATE') FROM pg_catalog.pg_namespace n WHERE n.nspname = 'public') AS public_create
             FROM pg_catalog.pg_roles r
             WHERE r.rolname = current_user`,
            undefined, client,
        )

        const result: InspectDbResult = {
            server: { version: info?.version, version_num: info?.version_num },
            postgis: { available: info?.postgis_available ?? null, installed: info?.postgis_installed ?? null },
            su: {
                user: info?.su_user,
                superuser: !!info?.superuser,
                rds_superuser: !!info?.rds_superuser,
                createrole: !!info?.createrole,
                create_on_database: !!info?.create_on_database,
            },
            candidates: [],
            // Anyone (PUBLIC) can CREATE in public (the default up to PG14; databases upgraded from there keep it).
            // Only reported: kazamap does not change the user's database
            public_create: !!info?.public_create,
        }

        if (config.user) {
            const role = await First(`SELECT rolcanlogin, rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1`, [config.user], client)
            // If superuser, users who can write SQL can do whatever the database superuser can (simple mode). The form shows a warning
            result.user = { name: config.user, exists: !!role, can_login: !!role?.rolcanlogin, superuser: !!role?.rolsuper }
        }

        const schemaName = _.trim(config.system_schema as string)
        if (schemaName && schemaName.toLowerCase() !== "public") {
            const ns = await First(`SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1`, [schemaName], client)
            result.schema = { name: schemaName, exists: !!ns, owner: ns?.owner ?? null }
        }

        // Candidates: schemas with both <prefix>db_versions and <prefix>tables_info. Names are read from the catalog and compared with
        // string functions (LIKE is not used: _ would match any character). System schemas are excluded
        const candidates = await Rows<{ schema: string, prefix: string, owner: string }>(
            `SELECT n.nspname AS schema,
                    pg_catalog.pg_get_userbyid(n.nspowner) AS owner,
                    left(c.relname, length(c.relname) - length($1)) AS prefix
             FROM pg_catalog.pg_class c
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relkind IN ('r', 'p')
               AND right(c.relname, length($1)) = $1
               AND n.nspname <> 'information_schema'
               AND left(n.nspname, 3) <> 'pg_'
               AND EXISTS (
                   SELECT 1 FROM pg_catalog.pg_class t
                   WHERE t.relnamespace = c.relnamespace
                     AND t.relkind IN ('r', 'p')
                     AND t.relname = left(c.relname, length(c.relname) - length($1)) || $2
               )
             ORDER BY 1, 2
             LIMIT ${MAX_CANDIDATES}`,
            [VERSION_TABLE, API_MARKER_TABLE], client,
        )

        // Versions are checked as migrate does (too new or stopped halfway cannot be chosen). Unreadable ones are unreadable
        for (const c of candidates ?? []) {
            // SECURITY (identifiers): First and Rows expand $T{...}, ${schema} and ${prefix} (ExpandSchema). A name containing them
            // would be expanded inside the escaped identifier and break the SQL, so such candidates are not read and marked unreadable
            if (EXPANDED_TOKEN.test(c.schema + c.prefix)) {
                result.candidates.push({ schema: c.schema, prefix: c.prefix, owner: c.owner, status: "unreadable", db: null, api: null })
                continue
            }
            try {
                const check = await CheckDbVersionAt(client, c.schema, c.prefix)
                result.candidates.push({ schema: c.schema, prefix: c.prefix, owner: c.owner, ...check })
            } catch (e) {
                console.warn("SETUP", "Inspect DB: cannot read db_versions", c.schema, c.prefix, e)
                result.candidates.push({ schema: c.schema, prefix: c.prefix, owner: c.owner, status: "unreadable", db: null, api: null })
            }
        }

        // Counts per user schema (kazamap's, tile-server's and system schemas excluded). Visible counts are those where the app user has
        // USAGE on the schema and table-level SELECT (column-level GRANTs alone are not counted). 0 if the app user does not exist yet
        // (a new role has nothing). has_*_privilege errors on unknown role names, so without the user it asks for current_user and
        // drops the result (aggregates are evaluated even inside CASE, so the SQL does not branch)
        const userExists = !!result.user?.exists || config.user === user
        const excluded = _.uniq(_.compact([
            ...result.candidates.map(c => c.schema),
            schemaName,
            TileSystemSchema(),
            TileCacheSchema(),
        ]))
        const schemas = await Rows<{ schema: string, tables: number, visible: number }>(
            `SELECT n.nspname AS schema,
                    count(c.oid)::int AS tables,
                    count(c.oid) FILTER (
                        WHERE pg_catalog.has_schema_privilege($1, n.oid, 'USAGE')
                          AND pg_catalog.has_table_privilege($1, c.oid, 'SELECT')
                    )::int AS visible
             FROM pg_catalog.pg_namespace n
             LEFT JOIN pg_catalog.pg_class c ON c.relnamespace = n.oid AND c.relkind = ANY($2::"char"[]) AND NOT c.relispartition
             WHERE n.nspname <> 'information_schema'
               AND left(n.nspname, 3) <> 'pg_'
               AND NOT (n.nspname = ANY($3::text[]))
             GROUP BY n.nspname
             ORDER BY n.nspname
             LIMIT ${MAX_SCHEMAS}`,
            [userExists ? config.user : user, COUNTED_RELKINDS, excluded], client,
        )
        result.schemas = (schemas ?? []).map(r => ({ name: r.schema, tables: r.tables, visible: userExists ? r.visible : 0 }))
        result.schemas_truncated = (schemas?.length ?? 0) >= MAX_SCHEMAS

        // Role checks for using an existing database in strict mode (inspect_strict.ts). Also connects per login connection
        const strict = await InspectStrictRoles(client, config, options)
        if (strict) { result.strict = strict }

        return result
    } catch (e) {
        console.error("SETUP", "Inspect DB: query error", e)
        return "DB_INSPECT_ERROR"
    } finally {
        try { await client.end() } catch { /* noop */ }
    }
}
