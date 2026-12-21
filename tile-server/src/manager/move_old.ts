import pg, { escapeIdentifier } from "pg"
import _ from "ansuko"
import { TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl"

// Helpers for tenant move: --copy-system (copy the ledger to the new DB) and --drop-old (remove what the old connection left behind).
// Everything runs on the connection it is given (cli.ts creates the connections). It does not rely on the search_path of that connection: every name is qualified.

/** Identity of a DB (postmaster start time, port, database oid). Tells whether two connections reach the same cluster and database even when host names or IP aliases differ. */
export type DbIdentity = { started: string, port: string, dbOid: string, database: string }

/** Reads the identity of the DB the client is connected to. */
export const DbIdentityOf = async (client: pg.Client): Promise<DbIdentity> => {
    const { rows: [r] } = await client.query<{ started: string, port: string, db_oid: string, database: string }>(
        `SELECT pg_catalog.pg_postmaster_start_time()::text AS started, pg_catalog.current_setting('port') AS port, d.oid::text AS db_oid, d.datname::text AS database
         FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`)
    return { started: r.started, port: r.port, dbOid: r.db_oid, database: r.database }
}

/** Same cluster (roles are shared). */
export const SameCluster = (a: DbIdentity, b: DbIdentity): boolean => a.started === b.started && a.port === b.port
/** Same database (dropping the old destination would drop the new destination's schemas). */
export const SameDatabase = (a: DbIdentity, b: DbIdentity): boolean => SameCluster(a, b) && a.dbOid === b.dbOid

/**
 * Ledger tables that are copied (layer definitions and map styles). Cache tables, job records (materialized_queries, tile_seeds, pmtiles_exports,
 * basemap_builds, cache_table_drops) and error records are not copied (they are rebuilt at the new destination).
 */
export const LEDGER_TABLES = ["map_configs", "map_styles"] as const

const tableOf = (schema: string, prefix: string, table: string): string => `${escapeIdentifier(schema)}.${escapeIdentifier(`${prefix}${table}`)}`

/** The ledger read from the old DB (a JSON of rows per table, and the row counts). */
export type SystemLedger = { rows: Record<string, string>, counts: Record<string, number> }

/**
 * SECURITY (config writes): reads the ledger rows (the old DB, as the current connection user). To keep the tables consistent with each other, it reads in a single read-only
 * transaction (REPEATABLE READ). Rows are kept as jsonb strings (numbers and timestamps are not converted to JS types).
 */
export const ReadSystemLedger = async (client: pg.Client, schema: string, prefix: string): Promise<SystemLedger> => {
    const ledger: SystemLedger = { rows: {}, counts: {} }
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY")
    try {
        for (const table of LEDGER_TABLES) {
            const { rows: [r] } = await client.query<{ n: number, rows: string }>(
                `SELECT pg_catalog.count(*)::int AS n, COALESCE(pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t)), '[]'::jsonb)::text AS rows FROM ${tableOf(schema, prefix, table)} t`)
            ledger.rows[table] = r.rows
            ledger.counts[table] = r.n
        }
        await client.query("COMMIT")
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw e
    }
    return ledger
}

/** Number of ledger rows (0 for a missing table). Used by --drop-old to check that the ledger has arrived at the new destination. */
export const LedgerRowCount = async (client: pg.Client, schema: string, prefix: string): Promise<number> => {
    let n = 0
    for (const table of LEDGER_TABLES) {
        const t = tableOf(schema, prefix, table)
        const { rows: [e] } = await client.query<{ ok: boolean }>("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS ok", [t])
        if (!e.ok) { continue }
        n += (await client.query<{ n: number }>(`SELECT pg_catalog.count(*)::int AS n FROM ${t}`)).rows[0].n
    }
    return n
}

/**
 * SECURITY (config writes): inserts the ledger rows into the new DB (on the owner role's connection). In a single transaction, and only when the destination ledger is
 * empty (so a restore that already brought it does not cause duplicates). On failure nothing is left behind.
 * The epoch of map_configs (a random value in tile cache keys) is renewed so tiles baked at the old destination are not served as the new destination's.
 * last_build_failed_at is cleared. cache_buster (the ?v= in URLs) stays as before. Returns the number inserted per table.
 */
export const CopySystemLedger = async (client: pg.Client, schema: string, prefix: string, ledger: SystemLedger): Promise<Record<string, number>> => {
    const copied: Record<string, number> = {}
    await client.query("BEGIN")
    try {
        for (const table of LEDGER_TABLES) {
            // So nothing else writes while inserting (the new destination is not serving yet, but just in case)
            await client.query(`LOCK TABLE ${tableOf(schema, prefix, table)} IN SHARE ROW EXCLUSIVE MODE`)
        }
        const nonEmpty: string[] = []
        for (const table of LEDGER_TABLES) {
            const { rows: [r] } = await client.query<{ n: number }>(`SELECT pg_catalog.count(*)::int AS n FROM ${tableOf(schema, prefix, table)}`)
            if (r.n > 0) { nonEmpty.push(`${prefix}${table} (${r.n} rows)`) }
        }
        if (!_.isEmpty(nonEmpty)) { throw new Error(`system_ledger_not_empty: ${nonEmpty.join(", ")}`) }
        for (const table of LEDGER_TABLES) {
            const t = tableOf(schema, prefix, table)
            const res = await client.query(`INSERT INTO ${t} SELECT * FROM pg_catalog.jsonb_populate_recordset(NULL::${t}, $1::jsonb)`, [ledger.rows[table]])
            copied[table] = res.rowCount ?? 0
        }
        await client.query(`UPDATE ${tableOf(schema, prefix, "map_configs")} SET epoch = pg_catalog.md5(pg_catalog.gen_random_uuid()::text), last_build_failed_at = NULL`)
        await client.query("COMMIT")
    } catch (e) {
        await _.swallow(() => client.query("ROLLBACK"))
        throw e
    }
    return copied
}

/** What --drop-old does with a role (a candidate decided by cli.ts from servers.yaml). */
export type OldRoleCandidate = {
    role: string, action: "drop" | "revoke_connect" | "keep", reason?: string
    /**
     * Sessions currently connected as that role on the old server (counts per database and application_name). Shown in the list only as a hint that an app outside
     * kazamap may use the role (right after a reload, old pool connections remain too, so this is not a reason to keep the role).
     */
    sessions?: string
}

/** Plan for removing the old destination (shown before anything is removed). */
export type DropOldPlan = {
    database: string
    /** Schemas to drop (those present in the old DB). */
    schemas: string[]
    /** Reasons the schemas cannot be dropped (if any, nothing is dropped). */
    blockers: string[]
    roles: OldRoleCandidate[]
    /** PUBLIC has CONNECT on the old database (REVOKE CONNECT alone leaves roles still able to connect). */
    publicConnect: boolean
    /** Owner role to SET ROLE to when dropping schemas (the old system_role; the admin user as is when none). */
    ownerRole: string | null
}

/**
 * SECURITY (irreversible delete): decides what to remove at the old destination (on the admin user's connection to the old server; read-only).
 * - Schemas: system_schema and its _cache. If an extension is installed in the schema, or something outside the schemas (a user's view, default, foreign key, etc.) depends on what is
 *   inside, it is not dropped (DROP SCHEMA ... CASCADE would also remove the user's objects). In that case nothing is dropped.
 * - Roles: missing ones are left out. Privileged roles (superuser, CREATEROLE, BYPASSRLS, REPLICATION) and the admin user itself are never dropped.
 *   A role that owns objects outside the schemas being dropped (in this database, or the database itself), or that owns objects or has privileges in other databases, is kept
 *   (user tables are never touched; for other databases DROP OWNED BY cannot reach and DROP ROLE would fail, so they are kept at planning time).
 *   Roles to drop or REVOKE come with the sessions connected right now.
 */
export const PlanDropOld = async (client: pg.Client, { schema, ownerRole, roles }: { schema: string, ownerRole: string | null, roles: OldRoleCandidate[] }): Promise<DropOldPlan> => {
    const wanted = [schema, TileCacheSchemaName(schema)]
    const { rows: found } = await client.query<{ oid: string, name: string }>(
        "SELECT oid::text AS oid, nspname::text AS name FROM pg_catalog.pg_namespace WHERE nspname = ANY($1::text[])", [wanted])
    const schemas = wanted.filter(s => found.some(f => f.name === s))
    const oids = found.map(f => f.oid)
    const blockers: string[] = []
    if (!_.isEmpty(oids)) {
        const { rows: exts } = await client.query<{ ext: string, ns: string }>(
            "SELECT e.extname::text AS ext, n.nspname::text AS ns FROM pg_catalog.pg_extension e JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace WHERE e.extnamespace = ANY($1::oid[])", [oids])
        for (const e of exts) { blockers.push(`extension ${e.ext} is installed in schema ${e.ns}`) }
        // Something outside the schemas depends on something inside (a table, function, type or the schema itself). Whether it is outside is judged by the schema of that object (for rules, defaults, constraints, triggers and policies, the schema of the table).
        // Kinds that cannot be told apart are treated as outside (erring on the side of not dropping).
        const { rows: deps } = await client.query<{ what: string }>(`
            WITH s AS (SELECT oid FROM pg_catalog.pg_namespace WHERE oid = ANY($1::oid[])),
            inside AS (
                SELECT 'pg_catalog.pg_class'::pg_catalog.regclass AS classid, c.oid FROM pg_catalog.pg_class c WHERE c.relnamespace IN (SELECT oid FROM s)
                UNION ALL SELECT 'pg_catalog.pg_proc'::pg_catalog.regclass, p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace IN (SELECT oid FROM s)
                UNION ALL SELECT 'pg_catalog.pg_type'::pg_catalog.regclass, t.oid FROM pg_catalog.pg_type t WHERE t.typnamespace IN (SELECT oid FROM s)
                UNION ALL SELECT 'pg_catalog.pg_namespace'::pg_catalog.regclass, s.oid FROM s
            ),
            dependents AS (
                SELECT DISTINCT d.classid, d.objid, d.objsubid FROM pg_catalog.pg_depend d
                JOIN inside r ON d.refclassid = r.classid AND d.refobjid = r.oid
                WHERE d.deptype IN ('n', 'a')
                  AND NOT EXISTS (SELECT FROM inside x WHERE x.classid = d.classid AND x.oid = d.objid)
            )
            SELECT pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) AS what FROM dependents d
            WHERE COALESCE(CASE d.classid
                WHEN 'pg_catalog.pg_class'::pg_catalog.regclass THEN (SELECT c.relnamespace FROM pg_catalog.pg_class c WHERE c.oid = d.objid)
                WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN (SELECT p.pronamespace FROM pg_catalog.pg_proc p WHERE p.oid = d.objid)
                WHEN 'pg_catalog.pg_type'::pg_catalog.regclass THEN (SELECT t.typnamespace FROM pg_catalog.pg_type t WHERE t.oid = d.objid)
                WHEN 'pg_catalog.pg_constraint'::pg_catalog.regclass THEN (SELECT k.connamespace FROM pg_catalog.pg_constraint k WHERE k.oid = d.objid)
                WHEN 'pg_catalog.pg_rewrite'::pg_catalog.regclass THEN (SELECT c.relnamespace FROM pg_catalog.pg_rewrite w JOIN pg_catalog.pg_class c ON c.oid = w.ev_class WHERE w.oid = d.objid)
                WHEN 'pg_catalog.pg_attrdef'::pg_catalog.regclass THEN (SELECT c.relnamespace FROM pg_catalog.pg_attrdef a JOIN pg_catalog.pg_class c ON c.oid = a.adrelid WHERE a.oid = d.objid)
                WHEN 'pg_catalog.pg_trigger'::pg_catalog.regclass THEN (SELECT c.relnamespace FROM pg_catalog.pg_trigger g JOIN pg_catalog.pg_class c ON c.oid = g.tgrelid WHERE g.oid = d.objid)
                WHEN 'pg_catalog.pg_policy'::pg_catalog.regclass THEN (SELECT c.relnamespace FROM pg_catalog.pg_policy p JOIN pg_catalog.pg_class c ON c.oid = p.polrelid WHERE p.oid = d.objid)
                WHEN 'pg_catalog.pg_default_acl'::pg_catalog.regclass THEN (SELECT a.defaclnamespace FROM pg_catalog.pg_default_acl a WHERE a.oid = d.objid)
            END, 0) NOT IN (SELECT oid FROM s)
            ORDER BY 1`, [oids])
        for (const d of deps) { blockers.push(`${d.what} (outside the schemas) depends on them`) }
    }

    const planned: OldRoleCandidate[] = []
    for (const c of roles) {
        if (c.action === "keep") { planned.push(c); continue }
        const { rows: [r] } = await client.query<{ oid: string, strong: boolean }>(
            `SELECT oid::text AS oid, rolsuper OR rolcreaterole OR rolbypassrls OR rolreplication OR rolname = current_user OR rolname = session_user AS strong
             FROM pg_catalog.pg_roles WHERE rolname = $1`, [c.role])
        if (!r) { planned.push({ role: c.role, action: "keep", reason: "does not exist on the old server" }); continue }
        if (r.strong) { planned.push({ role: c.role, action: "keep", reason: "privileged role (superuser, CREATEROLE, BYPASSRLS or REPLICATION) or the admin user itself" }); continue }
        if (c.action === "drop") {
            // Objects and privileges in other databases (pg_shdepend is a shared catalog, so at least the count for other databases is visible)
            const { rows: [other] } = await client.query<{ n: number, dbs: string | null }>(`
                SELECT pg_catalog.count(*)::int AS n, pg_catalog.string_agg(DISTINCT d.datname::text, ', ' ORDER BY d.datname::text) AS dbs
                FROM pg_catalog.pg_shdepend s JOIN pg_catalog.pg_database d ON d.oid = s.dbid
                WHERE s.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND s.refobjid = $1::oid AND d.datname <> pg_catalog.current_database()`, [r.oid])
            if (other.n > 0) {
                planned.push({ role: c.role, action: "keep", reason: `owns objects or has privileges in other databases: ${other.dbs}` })
                continue
            }
            // Owned objects (except the schemas being dropped and what is inside them). The ownership records in pg_shdepend are visible only for this database (and shared objects such as databases and tablespaces)
            const { rows: owned } = await client.query<{ what: string }>(`
                SELECT pg_catalog.pg_describe_object(s.classid, s.objid, s.objsubid) AS what
                FROM pg_catalog.pg_shdepend s CROSS JOIN LATERAL pg_catalog.pg_identify_object(s.classid, s.objid, s.objsubid) i
                WHERE s.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass AND s.refobjid = $1::oid AND s.deptype = 'o'
                  AND s.dbid IN (0, (SELECT d.oid FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()))
                  AND NOT (s.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass AND s.objid = ANY($2::oid[]))
                  AND (i.schema IS NULL OR i.schema <> ALL($3::text[]))
                ORDER BY 1`, [r.oid, oids, schemas])
            if (!_.isEmpty(owned)) {
                const shown = owned.slice(0, 5).map(o => o.what).join(", ") + (owned.length > 5 ? `, … (${owned.length} in all)` : "")
                planned.push({ role: c.role, action: "keep", reason: `owns objects outside the tile-server schemas: ${shown}` })
                continue
            }
        }
        const { rows: sessions } = await client.query<{ db: string, app: string, n: number }>(`
            SELECT COALESCE(a.datname::text, '-') AS db, COALESCE(NULLIF(a.application_name, ''), '-') AS app, pg_catalog.count(*)::int AS n
            FROM pg_catalog.pg_stat_activity a WHERE a.usename = $1 AND a.pid <> pg_catalog.pg_backend_pid() GROUP BY 1, 2 ORDER BY 1, 2`, [c.role])
        planned.push(_.isEmpty(sessions) ? c : { ...c, sessions: sessions.map(s => `${s.n} in ${s.db} (application_name ${s.app})`).join(", ") })
    }

    const { rows: [db] } = await client.query<{ database: string, public_connect: boolean }>(`
        SELECT d.datname::text AS database,
               d.datacl IS NULL OR EXISTS (SELECT FROM pg_catalog.aclexplode(d.datacl) a WHERE a.grantee = 0 AND a.privilege_type = 'CONNECT') AS public_connect
        FROM pg_catalog.pg_database d WHERE d.datname = pg_catalog.current_database()`)
    return { database: db.database, schemas, blockers, roles: planned, publicConnect: db.public_connect, ownerRole }
}

/** Result of --drop-old (what was dropped and what could not be). */
export type DropOldResult = { droppedSchemas: string[], revoked: string[], droppedRoles: string[], failed: string[] }

const pgError = (e: unknown): string => {
    const err = e as { code?: string, message?: string }
    return `${err?.code ? `${err.code} ` : ""}${err?.message ?? String(e)}`
}

/**
 * SECURITY (irreversible delete): drops what the plan says (on the admin user's connection to the old server). If there are blockers it does nothing (the caller stops).
 * Schemas are dropped in a single transaction (after SET ROLE to the owner role, which can drop them even if objects inside have other owners). Roles are dropped one by one
 * (DROP OWNED BY removes the privileges in this database, then DROP ROLE; it fails if objects or privileges remain in other databases).
 * It continues after a failure and returns what could not be dropped (the switch is already done, so nothing is rolled back). It does not throw (even if the connection drops, it returns what was dropped so far).
 */
export const ExecuteDropOld = async (client: pg.Client, plan: DropOldPlan): Promise<DropOldResult> => {
    const result: DropOldResult = { droppedSchemas: [], revoked: [], droppedRoles: [], failed: [] }
    if (!_.isEmpty(plan.blockers)) { return result }
    if (!_.isEmpty(plan.schemas)) {
        const drop = `DROP SCHEMA IF EXISTS ${plan.schemas.map(s => escapeIdentifier(s)).join(", ")} CASCADE`
        try {
            // BEGIN is also inside try (if the connection drops it returns instead of throwing, so the caller can write what was dropped to the audit log)
            await client.query("BEGIN")
            // If SET ROLE to the owner is not possible (no such role, or not a member), run as the admin user (a superuser or a member of the owner can still drop)
            let asOwner = false
            if (plan.ownerRole) {
                await client.query("SAVEPOINT kz_drop_old_owner")
                try {
                    await client.query(`SET LOCAL ROLE ${escapeIdentifier(plan.ownerRole)}`)
                    asOwner = true
                } catch {
                    await client.query("ROLLBACK TO SAVEPOINT kz_drop_old_owner")
                }
            }
            await client.query(drop)
            if (asOwner) { await client.query("RESET ROLE") }
            await client.query("COMMIT")
            result.droppedSchemas = [...plan.schemas]
        } catch (e) {
            await _.swallow(() => client.query("ROLLBACK"))
            result.failed.push(`schemas ${plan.schemas.join(", ")}: ${pgError(e)}`)
            // If the schemas remain, their owner roles cannot be dropped either, so return without dropping roles
            return result
        }
    }
    for (const r of plan.roles) {
        if (r.action === "revoke_connect") {
            try {
                await client.query(`REVOKE CONNECT ON DATABASE ${escapeIdentifier(plan.database)} FROM ${escapeIdentifier(r.role)}`)
                result.revoked.push(r.role)
            } catch (e) {
                result.failed.push(`REVOKE CONNECT from ${r.role}: ${pgError(e)}`)
            }
        } else if (r.action === "drop") {
            try {
                await client.query("BEGIN")
                await client.query(`DROP OWNED BY ${escapeIdentifier(r.role)}`)
                await client.query(`DROP ROLE ${escapeIdentifier(r.role)}`)
                await client.query("COMMIT")
                result.droppedRoles.push(r.role)
            } catch (e) {
                await _.swallow(() => client.query("ROLLBACK"))
                result.failed.push(`role ${r.role}: ${pgError(e)}`)
            }
        }
    }
    return result
}
