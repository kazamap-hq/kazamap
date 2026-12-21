// Data schema for simple mode with separate admin and app users.
// Since PG15, PUBLIC has no CREATE on public, so the app user created by setup (kazamap_app, ...) could create tables nowhere
// (no imports, no new tables). The same data schema as strict mode (STRICT_DATA_SCHEMA) is created, owned by the admin user,
// the app user gets USAGE and CREATE, and it becomes the default import target (import.default_schema in app.yaml).
// SECURITY (privileges): public is never touched. The bundled database has PostGIS in public, and granting CREATE there would let
// simple-mode users' SQL define functions that shadow PostGIS functions.
// The bundled database gets it without asking (kazamap owns it). For an existing database the user chooses with a checkbox on the screen
// (on by default; grant_data_schema: false skips it), because kazamap does not change the user's database unasked.
// This creates a schema and GRANTs, so every change needs human review. The API's manager/setup/db.ts runs it (inside the InitialDB transaction).
// Must not depend on Node APIs so the web UI can use it (it shows the SQL on the screen).

import { STRICT_DATA_SCHEMA } from "./create_roles"
import { IsSeparatedUser } from "./owner_role"

/** Quotes an identifier (a " inside is doubled) */
const ident = (name: string): string => `"${name.replace(/"/g, "\"\"")}"`

/**
 * Whether simple mode with separate users creates the data schema and grants it to the app user. builtin is the result of IsBuiltinDb
 * (the API decides it from env; this function does not).
 * Not in strict mode (sql_mode: strict): there create_roles grants to the pg_roles for the bundled database, or the DBA grants for an
 * existing one, and the app user only switches with SET ROLE.
 * Always for the bundled database; for an existing database unless grant_data_schema is false (the checkbox is on by default).
 */
export const WillGrantSimpleDataSchema = (
    db: { su_user?: unknown, user?: unknown, sql_mode?: unknown, create_roles?: unknown, grant_data_schema?: unknown } | null | undefined,
    builtin: boolean,
): boolean => {
    if (!db || !IsSeparatedUser(db)) { return false }
    if (db.sql_mode === "strict" || (db.create_roles !== undefined && db.create_roles !== null)) { return false }
    return builtin || db.grant_data_schema !== false
}

/**
 * SQL run as the admin user, in order: the data schema (owned by the admin user; not created if it exists) and USAGE, CREATE for the app user.
 * Not run if an existing schema is not owned by the admin user (the API checks first: db_data_schema_owner_mismatch).
 */
export const SimpleDataSchemaSql = ({ user, adminUser }: { user: string, adminUser: string }): string[] => {
    const schema = ident(STRICT_DATA_SCHEMA)
    return [
        `CREATE SCHEMA IF NOT EXISTS ${schema} AUTHORIZATION ${ident(adminUser)}`,
        `GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${ident(user)}`,
    ]
}
