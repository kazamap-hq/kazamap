import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto"
import pg, { escapeIdentifier, escapeLiteral } from "pg"
import _ from "ansuko"

// The default calculations (EffectiveOwnerRole, IsSeparatedUser) are used by the web UI too, so they live in shared/setup/owner_role.ts,
// which does not depend on pg
export { EffectiveOwnerRole, ExplicitOwnerRole, IsPublicSchema, IsReservedSchemaName, IsSeparatedUser, IsValidSystemPrefix, SchemaNameTooLong } from "../setup/owner_role"

// Prepares the owner role of kazamap's schema (system_role). Used by setup of the API and tile-server.
//
// When an existing database separates the admin user (su_user) from the app user (user), running migrate as the admin user would
// make the admin user own the tables and materialized views: the app user could not write, nor REFRESH _live
// (only the owner can REFRESH; it cannot be granted).
// So the owner is a NOLOGIN system_role and the app user is made its member (members inherit the owner's privileges).
//
//   1. PrepareOwnerRole (as the admin user, inside the caller's transaction): creates the role (or checks an existing one),
//      creates the app user if missing (API only), lets the admin user SET ROLE to it, creates the schema owned by the role,
//      installs extensions (postgis), and makes the app user a member.
//   2. WithOwnerRole: SET ROLE, then run migrate (what it creates is owned by the role).
//
// SECURITY (privileges): this grants privileges and needs human review. ExpandSchema is not used here (client.query directly);
// identifiers go through escapeIdentifier and values are bind parameters.

/** Failure codes (shown as is through views.setup.progress.status on the screen) */
export type OwnerRoleError =
    | "db_owner_role_not_allowed"
    | "db_schema_owner_mismatch"
    | "db_owner_role_error"

export interface OwnerRoleOptions {
    /** Owner role (system_role) */
    role: string
    /** kazamap's schema (public is not allowed; the caller rejects it) */
    schema: string
    /** App user (user). Made a member of the role */
    user: string
    /**
     * If the schema already exists, reuse its owner as the owner role (role is not used). tile-server only: the schema name is fixed
     * (TILE_SERVER_SYSTEM_SCHEMA), and tile-servers on the same database share it (their versions are aligned by the version check).
     * Stops if the owner is not a role that may be an owner.
     */
    adoptExistingOwner?: boolean
    /** Creates the app user (LOGIN) with this password if missing. Without it nothing is created (and GRANT then fails) */
    createUserPassword?: string
    /**
     * If the app user already exists, set LOGIN and the password (createUserPassword) again. The API does this only for the bundled
     * database (a retry after an earlier setup failed past database initialization and left only the user). tile-server's
     * tenant setup always does (for roles created by hand as NOLOGIN after a restore).
     * A superuser is never changed (db_owner_role_error; the check step stops first).
     */
    resetUserPassword?: boolean
    /**
     * Other kazamap schemas owned by the owner role (tile-server's dedicated cache schema). Created with AUTHORIZATION if missing;
     * otherwise their owner is checked. They also count as kazamap schemas in the ownership check (has_foreign).
     */
    extraSchemas?: string[]
    /** Extensions kazamap does not require but installs anyway (pg_trgm on the bundled database). Installed after postgis with IF NOT EXISTS */
    extraExtensions?: string[]
}

/** Extensions installed only on the bundled database (db in compose). kazamap works without them (search falls back to prefix and substring matching) */
export const BUILTIN_DB_EXTENSIONS = ["pg_trgm"]

/** SCRAM-SHA-256 iteration count (same as PostgreSQL's default scram_iterations) */
const SCRAM_ITERATIONS = 4096

/**
 * SECURITY (secrets): SCRAM-SHA-256 verifier of a password (the form stored in pg_authid, built the same way as psql's \password).
 * A plain password in CREATE ROLE / ALTER ROLE ... PASSWORD can remain in the server log (log_statement and so on), so a verifier is sent.
 * SASLprep (Unicode normalization) does nothing to printable ASCII, so passwords with any other character get no verifier
 * (undefined; the caller rejects them).
 * Used to create the app user (createLoginUser) and to change the bundled database's admin password (ChangeAdminPassword in the API's manager/setup/db.ts).
 */
export const ScramVerifier = (password: string): string | undefined => {
    if (!/^[\x20-\x7e]+$/.test(password)) { return undefined }
    const salt = randomBytes(16)
    const salted = pbkdf2Sync(password, salt, SCRAM_ITERATIONS, 32, "sha256")
    const clientKey = createHmac("sha256", salted).update("Client Key").digest()
    const storedKey = createHash("sha256").update(clientKey).digest()
    const serverKey = createHmac("sha256", salted).update("Server Key").digest()
    return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`
}

/** Creates the app user (LOGIN). No other attributes (SUPERUSER and so on) */
const createLoginUser = async (client: pg.Client, user: string, password: string): Promise<void> => {
    // The verifier has only letters, digits and +/=$:, so escapeLiteral is enough. A password without a verifier (non-ASCII) would
    // reach the server in plain text, so it is rejected (the check step reports DB_USER_PASSWORD_INVALID).
    const verifier = ScramVerifier(password)
    if (!verifier) { throw new Error("password must be printable ASCII") }
    await client.query(`CREATE ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(verifier)}`)
}

/**
 * Sets LOGIN and the password again on an existing user (same verifier as createLoginUser; for resetUserPassword of PrepareOwnerRole
 * and resetPassword of PrepareRenderRole).
 * LOGIN is set too because CREATE ROLE defaults to NOLOGIN, and ALTER ROLE ... PASSWORD alone would leave the role unable to sign in.
 * Other attributes are left unchanged.
 */
const resetLoginUserPassword = async (client: pg.Client, user: string, password: string): Promise<void> => {
    const verifier = ScramVerifier(password)
    if (!verifier) { throw new Error("password must be printable ASCII") }
    await client.query(`ALTER ROLE ${escapeIdentifier(user)} LOGIN PASSWORD ${escapeLiteral(verifier)}`)
}

/** Options of PrepareRenderRole (preparing the render user) */
export interface RenderRoleOptions {
    /** Connection user. It is allowed to SET ROLE to the render user, so it can drop cache tables as their owner */
    user: string
    /** Render user (db.render.user in servers.yaml) */
    render: string
    /** Creates the render user with this password if missing (LOGIN, SCRAM verifier). undefined creates nothing (stops if missing) */
    createPassword?: string
    /** If the render user exists, set LOGIN and createPassword again (tenant setup). Does nothing without createPassword */
    resetPassword?: boolean
    /** Dedicated cache schema. When given, the render user creates the cache tables (role_mode: ignore) */
    cacheSchema?: string
    /** Objects to grant SELECT on to the render user (`<schema>.<name>`, render_select in servers.yaml) */
    select: string[]
}

/** Result of preparing the render user. invokerViews are security_invoker views (their underlying tables need SELECT too; only reported) */
export type RenderRoleResult =
    | { ok: true, created: boolean, reset: boolean, invokerViews: string[] }
    | { ok: false, reason: "db_render_user_not_found" | "db_render_select_not_found" | "db_render_user_not_allowed", missing: string[] }

/**
 * SECURITY (privileges): prepares the render user (tile-server's `kazamap-tile tenant setup` and `tenant grant`). Runs on the admin
 * user's connection inside the caller's transaction. Same SQL as the guide gives for a separate render user: create it if missing
 * (no other attributes), USAGE and CREATE on the cache schema, membership so the connection user can SET ROLE to it
 * (INHERIT FALSE on PG 16 and later; a plain GRANT up to 15, which cannot switch INHERIT), SELECT on select and USAGE on their schemas.
 * Only adds: SELECT is not revoked from objects removed from select (it cannot be told apart from privileges granted by others).
 * An existing render user gets LOGIN and the password again only with resetPassword (tenant setup; for roles created by hand as NOLOGIN).
 * Other attributes are not changed. If something in select does not exist, stops without doing anything.
 * If the render user is a powerful role (superuser, CREATEROLE, BYPASSRLS, REPLICATION, starts with pg_, the admin user itself, or
 * the same as the connection user), stops without granting anything. Otherwise a typo such as postgres in render.user would let the
 * connection user SET ROLE to that role, and the startup [SECURITY] warning (WarnRenderUser) only appears after the grant.
 * When changing: keep this check before any GRANT.
 */
export const PrepareRenderRole = async (client: pg.Client, options: RenderRoleOptions): Promise<RenderRoleResult> => {
    const { user, render, cacheSchema, select } = options
    const renderIdent = escapeIdentifier(render)
    const rels = _.uniq(select)
    // The name format is checked by the servers.yaml validation (<schema>.<name>, no quotes or dots). Here they are quoted as identifiers
    const quoted = rels.map(r => { const [schema, name] = r.split("."); return { rel: r, schema, ident: `${escapeIdentifier(schema)}.${escapeIdentifier(name)}` } })
    const { rows: found } = await client.query<{ ident: string, oid: number | null }>(
        "SELECT q.ident, to_regclass(q.ident)::oid AS oid FROM unnest($1::text[]) AS q(ident)", [quoted.map(q => q.ident)])
    const missing = quoted.filter(q => !found.find(f => f.ident === q.ident)?.oid).map(q => q.rel)
    if (!_.isEmpty(missing)) { return { ok: false, reason: "db_render_select_not_found", missing } }

    if (render === user || render.toLowerCase().startsWith("pg_")) { return { ok: false, reason: "db_render_user_not_allowed", missing: [render] } }
    const { rows: [role] } = await client.query<{ strong: boolean }>(
        `SELECT r.rolsuper OR r.rolcreaterole OR r.rolbypassrls OR r.rolreplication OR r.rolname = current_user AS strong
           FROM pg_catalog.pg_roles r WHERE r.rolname = $1`, [render])
    if (role?.strong) { return { ok: false, reason: "db_render_user_not_allowed", missing: [render] } }
    const exists = !!role
    if (!exists) {
        if (options.createPassword === undefined) { return { ok: false, reason: "db_render_user_not_found", missing: [render] } }
        await createLoginUser(client, render, options.createPassword)
    }
    // Powerful roles were stopped above, so only a render user that owns nothing gets LOGIN and the password here
    const reset = exists && !!options.resetPassword && options.createPassword !== undefined
    if (reset) { await resetLoginUserPassword(client, render, options.createPassword!) }
    if (cacheSchema) {
        await client.query(`GRANT USAGE, CREATE ON SCHEMA ${escapeIdentifier(cacheSchema)} TO ${renderIdent}`)
        const { rows: [{ num }] } = await client.query<{ num: string }>("SELECT current_setting('server_version_num') AS num")
        await client.query(Number(num) >= 160000
            ? `GRANT ${renderIdent} TO ${escapeIdentifier(user)} WITH INHERIT FALSE, SET TRUE`
            : `GRANT ${renderIdent} TO ${escapeIdentifier(user)}`)
    }
    for (const schema of _.uniq(quoted.map(q => q.schema))) {
        await client.query(`GRANT USAGE ON SCHEMA ${escapeIdentifier(schema)} TO ${renderIdent}`)
    }
    if (!_.isEmpty(quoted)) {
        await client.query(`GRANT SELECT ON ${quoted.map(q => q.ident).join(", ")} TO ${renderIdent}`)
    }
    const { rows: invoker } = await client.query<{ rel: string }>(
        `SELECT c.oid::regclass::text AS rel FROM pg_catalog.pg_class c
          WHERE c.oid = ANY ($1::oid[]) AND c.relkind = 'v'
            AND coalesce('security_invoker=true' = ANY (c.reloptions) OR 'security_invoker=on' = ANY (c.reloptions), false)
          ORDER BY 1`, [found.map(f => f.oid)])
    return { ok: true, created: !exists, reset, invokerViews: invoker.map(r => r.rel) }
}

/** Result of the preparation. role is the role actually made owner (the existing owner when reused). Pass it to WithOwnerRole */
export type PrepareOwnerRoleResult = { ok: true, role: string } | { ok: false, reason: OwnerRoleError }

const schemaOwner = async (client: pg.Client, schema: string): Promise<string | undefined> =>
    (await client.query(`SELECT pg_catalog.pg_get_userbyid(nspowner) AS owner FROM pg_catalog.pg_namespace WHERE nspname = $1`, [schema])).rows[0]?.owner

/**
 * SECURITY (privileges): whether a role may be the owner. Everything it has is handed to the app user, so roles with special
 * privileges, or that could gain privileges through other roles, are rejected. It must have none of superuser, CREATEROLE, CREATEDB,
 * REPLICATION, BYPASSRLS or LOGIN; be a member of no other role; be neither the admin user nor the app user; not start with pg_
 * (reserved); and own nothing and hold no privileges outside kazamap's schemas. A freshly created role
 * (NOLOGIN, no memberships, owns nothing) passes.
 */
const checkExistingRole = async (client: pg.Client, { role, user, schema, extraSchemas = [] }: OwnerRoleOptions): Promise<"missing" | "ok" | OwnerRoleError> => {
    if (role.toLowerCase().startsWith("pg_") || role === user) { return "db_owner_role_not_allowed" }
    // has_foreign: objects and ACL entries of the role (pg_shdepend, which also covers other databases and GRANTs on databases and
    // tablespaces) outside kazamap's schemas in this database (the schema itself, tables, sequences, views, functions, types).
    // Making, say, the long-time owner of HR tables the owner would hand all of those to the app user through the GRANT.
    // When tile-server reuses an existing schema owner (adoptExistingOwner), it owns only things inside that schema, so it passes.
    const r = await client.query(
        `SELECT r.rolname = current_user AS is_current,
                r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls OR r.rolcanlogin AS privileged,
                EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = r.oid) AS has_memberships,
                EXISTS (
                    SELECT 1 FROM pg_catalog.pg_shdepend d
                    WHERE d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
                      AND d.refobjid = r.oid
                      AND NOT (
                          d.dbid = (SELECT db.oid FROM pg_catalog.pg_database db WHERE db.datname = pg_catalog.current_database())
                          AND (
                              (d.classid = 'pg_catalog.pg_namespace'::pg_catalog.regclass
                                  AND d.objid IN (SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname = ANY($2::name[])))
                              OR (d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND EXISTS (
                                  SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
                                  WHERE c.oid = d.objid AND n.nspname = ANY($2::name[])))
                              OR (d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND EXISTS (
                                  SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                                  WHERE p.oid = d.objid AND n.nspname = ANY($2::name[])))
                              OR (d.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND EXISTS (
                                  SELECT 1 FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
                                  WHERE t.oid = d.objid AND n.nspname = ANY($2::name[])))
                          )
                      )
                ) AS has_foreign
         FROM pg_catalog.pg_roles r
         WHERE r.rolname = $1`,
        [role, [schema, ...extraSchemas]],
    )
    const row = r.rows[0]
    if (!row) { return "missing" }
    return row.is_current || row.privileged || row.has_memberships || row.has_foreign ? "db_owner_role_not_allowed" : "ok"
}

/**
 * Checks, read-only, whether a role may be the owner (creates and changes nothing). Used by the check of a database connection change
 * to reject the new database's owner role before the switch. missing means it does not exist yet (PrepareOwnerRole creates it as NOLOGIN).
 * is_current compares with current_user, so call it on a connection as the admin user or the app user.
 */
export const CheckOwnerRole = (client: pg.Client, options: Omit<OwnerRoleOptions, "adoptExistingOwner" | "createUserPassword">) =>
    checkExistingRole(client, options)

/**
 * Lets the admin user SET ROLE to the role (needed to create the schema with AUTHORIZATION and to run migrate under SET ROLE).
 * From PG16, a CREATEROLE user that created a role has only ADMIN on it and cannot SET (the createrole_self_grant default),
 * so it grants the role to itself. Does nothing for a superuser.
 */
const ensureCanSetRole = async (client: pg.Client, role: string): Promise<void> => {
    const { can, pg16 } = await canSetRole(client, role)
    if (can) { return }
    await client.query(`GRANT ${escapeIdentifier(role)} TO CURRENT_USER${pg16 ? " WITH SET TRUE" : ""}`)
}

/** Whether the connected role can SET ROLE to the role (a superuser always can). pg16: PG16 or later (SET was split from MEMBER) */
const canSetRole = async (client: pg.Client, role: string): Promise<{ can: boolean, pg16: boolean }> => {
    // Branching is done in JS: a name embedded in a DO block would break the dollar quoting if it contains $$
    const me = (await client.query(
        `SELECT rolsuper, current_setting('server_version_num')::int AS version_num FROM pg_catalog.pg_roles WHERE rolname = current_user`,
    )).rows[0]
    const pg16 = Number(me?.version_num) >= 160000
    if (me?.rolsuper) { return { can: true, pg16 } }
    const can = (await client.query(`SELECT pg_catalog.pg_has_role(current_user, $1, $2) AS ok`, [role, pg16 ? "SET" : "MEMBER"])).rows[0]?.ok
    return { can: !!can, pg16 }
}

/**
 * Extensions kazamap uses. They need a superuser (rds_superuser on RDS), so the admin user installs them before SET ROLE.
 * Same statements as migrate's 0-initial.sql (if installed, CREATE EXTENSION IF NOT EXISTS in migrate does nothing).
 * Only installs; never ALTER EXTENSION ... UPDATE. Updating PostGIS is the DBA's call, and on RDS it goes with the engine version.
 */
const addExtensions = async (client: pg.Client, extra: string[] = []): Promise<void> => {
    for (const name of ["postgis", ...extra]) {
        await client.query(`CREATE EXTENSION IF NOT EXISTS ${escapeIdentifier(name)}`)
    }
}

/**
 * On the admin user's connection, prepares the owner role, schema, extensions and membership (step 1). Call it inside the caller's
 * BEGIN ... COMMIT. Existing things are not created again (IF NOT EXISTS). Nothing is dropped: shared things are never removed.
 */
export const PrepareOwnerRole = async (client: pg.Client, options: OwnerRoleOptions): Promise<PrepareOwnerRoleResult> => {
    const { schema, user, adoptExistingOwner } = options
    const fail = (reason: OwnerRoleError): PrepareOwnerRoleResult => ({ ok: false, reason })

    // When reusing, the existing schema owner becomes the owner role (it goes through the same check below)
    const role = (adoptExistingOwner && await schemaOwner(client, schema)) || options.role
    const roleIdent = escapeIdentifier(role)

    const existing = await checkExistingRole(client, { ...options, role })
    if (existing !== "ok" && existing !== "missing") { return fail(existing) }

    try {
        if (existing === "missing") {
            await client.query(`CREATE ROLE ${roleIdent} NOLOGIN`)
        }
        if (options.createUserPassword) {
            const found = await client.query<{ rolsuper: boolean }>(`SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = $1`, [user])
            if (!found.rowCount) {
                await createLoginUser(client, user, options.createUserPassword)
            } else if (options.resetUserPassword) {
                if (found.rows[0].rolsuper) { return fail("db_owner_role_error") }
                await resetLoginUserPassword(client, user, options.createUserPassword)
            }
        }
        await ensureCanSetRole(client, role)

        // An existing schema keeps its owner (nothing is taken from another owner). A different owner stops here
        // (setting system_role to that owner makes it usable)
        for (const s of [schema, ...(options.extraSchemas ?? [])]) {
            await client.query(`CREATE SCHEMA IF NOT EXISTS ${escapeIdentifier(s)} AUTHORIZATION ${roleIdent}`)
            if (await schemaOwner(client, s) !== role) { return fail("db_schema_owner_mismatch") }
        }

        await addExtensions(client, options.extraExtensions)

        await client.query(`GRANT ${roleIdent} TO ${escapeIdentifier(user)}`)
    } catch (e) {
        console.error("SETUP", "PrepareOwnerRole error", e)
        return fail("db_owner_role_error")
    }
    return { ok: true, role }
}

/**
 * SET ROLE, run fn, then (even on failure) go back to the role at entry (step 2). What fn creates is owned by the role.
 * It goes back to current_user at entry (RESET ROLE if that is the session user). Always using RESET ROLE would make the rest of an
 * outer call run as the admin user (the more powerful side) when nested.
 */
export const WithOwnerRole = async <T>(client: pg.Client, role: string, fn: () => Promise<T>): Promise<T> => {
    const { rows: [before] } = await client.query<{ cur: string, ses: string }>("SELECT current_user AS cur, session_user AS ses")
    await client.query(`SET ROLE ${escapeIdentifier(role)}`)
    try {
        return await fn()
    } finally {
        try {
            await client.query(before.cur === before.ses ? "RESET ROLE" : `SET ROLE ${escapeIdentifier(before.cur)}`)
        } catch { /* The connection is gone or the transaction is aborted (the caller's ROLLBACK undoes SET ROLE too) */ }
    }
}

/** Failure of the pre-upgrade check (reported by the upgrade CLI) */
export type OwnerUpgradeError =
    | "db_schema_not_found"
    | "db_schema_owner_mismatch"
    | "db_owner_role_cannot_set"

/**
 * First step of an upgrade where the admin user and the app user are separate (--su-user of the upgrade CLI). Call it on the admin
 * user's connection, outside a transaction. Checks that the schema exists and is owned by role and that the admin user can
 * SET ROLE to role, then installs extensions. Then run WithOwnerRole(client, role, migrate).
 * SECURITY (privileges): creates or changes no role, schema or membership (that is PrepareOwnerRole's job in setup); granting here
 * could add privileges on every upgrade. If SET ROLE is not possible, an administrator runs `GRANT <role> TO <admin user>`
 * (with WITH SET TRUE on PG16 and later).
 */
export const PrepareOwnerUpgrade = async (
    client: pg.Client, { role, schema, extraSchemas = [], extraExtensions }: { role: string, schema: string, extraSchemas?: string[], extraExtensions?: string[] },
): Promise<{ ok: true } | { ok: false, reason: OwnerUpgradeError }> => {
    const owner = await schemaOwner(client, schema)
    if (owner === undefined) { return { ok: false, reason: "db_schema_not_found" } }
    if (owner !== role) { return { ok: false, reason: "db_schema_owner_mismatch" } }
    if (!(await canSetRole(client, role)).can) { return { ok: false, reason: "db_owner_role_cannot_set" } }
    // Only kazamap schemas that a new version starts to need (tile-server's dedicated cache schema) are created. After SET ROLE the
    // owner role cannot CREATE SCHEMA (it has no CREATE on the database), so the admin user creates it here with AUTHORIZATION.
    // Roles, memberships and privileges are not changed (an existing schema only has its owner checked).
    for (const s of extraSchemas) {
        const o = await schemaOwner(client, s)
        if (o === undefined) {
            await client.query(`CREATE SCHEMA ${escapeIdentifier(s)} AUTHORIZATION ${escapeIdentifier(role)}`)
        } else if (o !== role) {
            return { ok: false, reason: "db_schema_owner_mismatch" }
        }
    }
    await addExtensions(client, extraExtensions)
    return { ok: true }
}
