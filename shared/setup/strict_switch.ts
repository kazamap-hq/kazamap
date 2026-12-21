// Builds the SQL run on the bundled database when switching from simple to strict mode.
// SECURITY (privileges, role creation): this creates roles, GRANTs and moves ownership, so every change needs human review.
// It only builds the SQL (the API's manager/setup/strict_switch.ts runs it; check shows it on the confirmation screen).
// Must not depend on Node APIs so the web UI can use it (same as create_roles.ts).
//
// - SeparateSql: splits a setup where the app user is the admin user. Creates the app user (LOGIN) and the API's and tile-server's
//   owner roles (NOLOGIN), makes the app user a member of the owner roles (INHERIT, same as PrepareOwnerRole in the first setup),
//   and moves ownership of kazamap's schemas.
// - OwnerMoveSql: moves ownership of tables, views, materialized views, sequences, foreign tables, functions and types
//   (ALTER ... OWNER TO). REASSIGN OWNED is not used: it would also move the database and extensions. Indexes, column sequences
//   and row types move with their table, so no statement is run for them (column sequences are still listed for the GRANTs).
// - DropTablesSql: cache tables created in simple mode (strict mode recreates them per role).
// - StrictDataGrantSql: GRANTs per data schema. Tables are named one by one: ON ALL TABLES IN SCHEMA is not used, because it would
//   also make objects owned by extensions in public writable. New tables get ALTER DEFAULT PRIVILEGES FOR ROLE <writer role>.

import type { StrictSchemaAccess, StrictSwitchObject } from "../types/setup"
import { QuoteRoleIdent, SAFE_ATTRIBUTES, WRITER_SEQUENCE_PRIVILEGES, WriterTablePrivileges } from "./create_roles"

const ident = QuoteRoleIdent
const qualified = (o: { schema: string, name: string }) => `${ident(o.schema)}.${ident(o.name)}`

/** Kinds granted as tables (excluding sequences, functions and types) */
const RELATION_KINDS: StrictSwitchObject["kind"][] = ["table", "partitioned_table", "view", "mview", "foreign_table"]

/** Head of ALTER ... OWNER TO */
const ALTER_OF: Record<StrictSwitchObject["kind"], string> = {
    table: "ALTER TABLE",
    partitioned_table: "ALTER TABLE",
    view: "ALTER VIEW",
    mview: "ALTER MATERIALIZED VIEW",
    sequence: "ALTER SEQUENCE",
    foreign_table: "ALTER FOREIGN TABLE",
    // Functions, procedures and aggregates (PG11+)
    routine: "ALTER ROUTINE",
    type: "ALTER TYPE",
    domain: "ALTER DOMAIN",
}

/** SQL that moves ownership (one statement per object; column sequences move with their table and are skipped) */
export const OwnerMoveSql = (objects: StrictSwitchObject[], role: string): string[] =>
    objects.filter(o => !o.column).map(o => `${ALTER_OF[o.kind]} ${qualified(o)}${o.kind === "routine" ? `(${o.args ?? ""})` : ""} OWNER TO ${ident(role)}`)

/** SQL that drops tables (cache tables; do not pass anything that is not a table) */
export const DropTablesSql = (objects: StrictSwitchObject[]): string[] =>
    objects.filter(o => o.kind === "table" || o.kind === "partitioned_table").map(o => `DROP TABLE IF EXISTS ${qualified(o)}`)

/**
 * SECURITY (privileges, role creation): SQL that splits a setup where the app user is the admin user (the result has the same shape
 * as SeparatedDbValue and TileDbFromApiDb in the first setup). password is the value written to the app user's PASSWORD
 * (an SQL literal: the runner passes the SCRAM verifier, the confirmation screen a redacted value).
 * tileOwnerRole and tileSchemas only when tile-server uses the same database. Objects inside the schemas are moved separately by OwnerMoveSql.
 */
export const SeparateSql = (
    { appUser, ownerRole, tileOwnerRole, systemSchema, tileSchemas }:
        { appUser: string, ownerRole: string, tileOwnerRole: string | null, systemSchema: string, tileSchemas: string[] },
    password: string,
): string[] => {
    const out = [
        `CREATE ROLE ${ident(appUser)} LOGIN ${SAFE_ATTRIBUTES} PASSWORD ${password}`,
        `CREATE ROLE ${ident(ownerRole)} NOLOGIN ${SAFE_ATTRIBUTES}`,
        `GRANT ${ident(ownerRole)} TO ${ident(appUser)}`,
        `ALTER SCHEMA ${ident(systemSchema)} OWNER TO ${ident(ownerRole)}`,
    ]
    if (tileOwnerRole) {
        out.push(`CREATE ROLE ${ident(tileOwnerRole)} NOLOGIN ${SAFE_ATTRIBUTES}`, `GRANT ${ident(tileOwnerRole)} TO ${ident(appUser)}`)
        for (const s of tileSchemas) { out.push(`ALTER SCHEMA ${ident(s)} OWNER TO ${ident(tileOwnerRole)}`) }
    }
    return out
}

/** One schema for StrictDataGrantSql. objects are those whose ownership moves (created by kazamap in simple mode); column sequences are included for the GRANTs */
export interface StrictDataSchema {
    name: string
    objects: StrictSwitchObject[]
}

/**
 * SECURITY (privileges): GRANTs per data schema. access(schema, pg_role) gives read / write / none:
 * - read: USAGE and SELECT on each table
 * - write: USAGE and CREATE, SELECT, INSERT, UPDATE, DELETE on each table (plus MAINTAIN on pg17; WriterTablePrivileges),
 *   and USAGE, SELECT, UPDATE on sequences
 * - Tables a writer role creates later: SELECT for read roles, the same privileges as above for the other writer roles
 *   (sequences: USAGE, SELECT, UPDATE)
 * owner (the role that becomes owner of the data created in simple mode) owns the tables, so it is left out of the per-table GRANTs
 * (it still gets the schema privileges).
 */
export const StrictDataGrantSql = (
    roles: string[], schemas: StrictDataSchema[], access: (schema: string, pgRole: string) => StrictSchemaAccess,
    { owner, pg17 }: { owner?: string, pg17: boolean },
): string[] => {
    const writerTable = WriterTablePrivileges(pg17)
    const out: string[] = []
    for (const s of schemas) {
        const schema = ident(s.name)
        const readers = roles.filter(r => access(s.name, r) === "read")
        const writers = roles.filter(r => access(s.name, r) === "write")
        if (readers.length) { out.push(`GRANT USAGE ON SCHEMA ${schema} TO ${readers.map(ident).join(", ")}`) }
        if (writers.length) { out.push(`GRANT USAGE, CREATE ON SCHEMA ${schema} TO ${writers.map(ident).join(", ")}`) }
        const relations = s.objects.filter(o => RELATION_KINDS.includes(o.kind)).map(qualified)
        const sequences = s.objects.filter(o => o.kind === "sequence").map(qualified)
        const tableReaders = readers.filter(r => r !== owner)
        const tableWriters = writers.filter(r => r !== owner)
        if (relations.length && tableReaders.length) {
            out.push(`GRANT SELECT ON TABLE ${relations.join(", ")} TO ${tableReaders.map(ident).join(", ")}`)
        }
        if (relations.length && tableWriters.length) {
            out.push(`GRANT ${writerTable} ON TABLE ${relations.join(", ")} TO ${tableWriters.map(ident).join(", ")}`)
        }
        if (sequences.length && tableWriters.length) {
            out.push(`GRANT ${WRITER_SEQUENCE_PRIVILEGES} ON SEQUENCE ${sequences.join(", ")} TO ${tableWriters.map(ident).join(", ")}`)
        }
        for (const w of writers) {
            if (readers.length) {
                out.push(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT SELECT ON TABLES TO ${readers.map(ident).join(", ")}`)
            }
            const others = writers.filter(o => o !== w)
            if (others.length) {
                out.push(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT ${writerTable} ON TABLES TO ${others.map(ident).join(", ")}`)
                out.push(`ALTER DEFAULT PRIVILEGES FOR ROLE ${ident(w)} IN SCHEMA ${schema} GRANT ${WRITER_SEQUENCE_PRIVILEGES} ON SEQUENCES TO ${others.map(ident).join(", ")}`)
            }
        }
    }
    return out
}
