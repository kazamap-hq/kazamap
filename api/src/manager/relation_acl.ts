import pg from "pg"
import { Rows, pgClient } from "kazamap-shared/helpers/db"

// When a table or materialized view is rebuilt, puts the previous one's privileges (GRANT) and comments back.
// Used when rebuilding an append table's _live (adding a geometry later, table_geometry.ts) and when replacing a plain table
// (re-import, ingest/write.ts).
//
// SECURITY (privileges): re-granting.
// - Reads the previous relacl (attacl for columns) with aclexplode and re-grants privileges held by anyone other than the owner.
//   Privilege types are matched against a fixed list (GRANTABLE_PRIVILEGES), role names go through escapeIdentifier (PUBLIC as is),
//   and column names are only those present in both the old and the new relation (matched in pg_attribute).
// - The re-grant is done by the caller's effective role (the new owner), so the grantor differs from the original. Privileges of the
//   owner are not re-granted, since the owner changes.
// - Comments go through escapeLiteral.
// - Before re-granting, every non-owner privilege on the new relation is revoked (the creating role's ALTER DEFAULT PRIVILEGES adds
//   some). Only adding the old privileges would add ones that were not there (SELECT / INSERT to PUBLIC and so on) and bring back
//   default privileges that had been revoked. The result is exactly the previous ACL.
// - SQL is qualified with pg_catalog (`grantee = 0` has no exact pg_catalog match for oid and int4).
// - Everyone (grantee = 0) is kept as NULL and written as unquoted PUBLIC. A real role named "PUBLIC" stays a quoted name
//   (writing both as the string 'PUBLIC' would re-grant a real role's privileges to everyone after the rebuild).
// When changing: keep the revoke-then-grant order and the NULL / "PUBLIC" distinction.

const q = pg.escapeIdentifier

/** Grantee for GRANT / REVOKE (null is everyone = unquoted PUBLIC) */
const granteeSql = (grantee: string | null) => grantee === null ? "PUBLIC" : q(grantee)

/** Privileges that may be re-granted (aclexplode's privilege_type). Checked with includes, since the list may change */
const GRANTABLE_PRIVILEGES = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "MAINTAIN"]

/** Grantee role name (NULL for everyone = grantee 0) */
const GRANTEE_SQL = "CASE WHEN a.grantee = 0::oid THEN NULL ELSE pg_catalog.pg_get_userbyid(a.grantee) END"

const ACL_SQL = `
SELECT NULL::text AS column_name, a.privilege_type, a.is_grantable, ${GRANTEE_SQL} AS grantee
FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
WHERE c.oid = $1::oid AND a.grantee <> c.relowner
UNION ALL
SELECT att.attname::text, a.privilege_type, a.is_grantable, ${GRANTEE_SQL}
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL,
     pg_catalog.aclexplode(att.attacl) a
WHERE c.oid = $1::oid AND a.grantee <> c.relowner
ORDER BY 1 NULLS FIRST, 4, 2`

const COMMENT_SQL = `
SELECT NULL::text AS column_name, pg_catalog.obj_description($1::oid, 'pg_class') AS comment
UNION ALL
SELECT att.attname::text, pg_catalog.col_description($1::oid, att.attnum::int4)
FROM pg_catalog.pg_attribute att
WHERE att.attrelid = $1::oid AND att.attnum > 0 AND NOT att.attisdropped AND pg_catalog.col_description($1::oid, att.attnum::int4) IS NOT NULL`

// Grantees of non-owner privileges on the new relation (table relacl and column attacl). ref is a quoted "schema.name"
const NEW_GRANTEES_SQL = `
SELECT DISTINCT ${GRANTEE_SQL} AS grantee
FROM pg_catalog.pg_class c, pg_catalog.aclexplode(c.relacl) a
WHERE c.oid = pg_catalog.to_regclass($1)::oid AND a.grantee <> c.relowner
UNION
SELECT ${GRANTEE_SQL}
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_attribute att ON att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL,
     pg_catalog.aclexplode(att.attacl) a
WHERE c.oid = pg_catalog.to_regclass($1)::oid AND a.grantee <> c.relowner`

export interface RelationGrants {
    /** grantee is the grantee's role name; null for everyone (PUBLIC) */
    acl: { column_name: string | null, privilege_type: string, is_grantable: boolean, grantee: string | null }[]
    comments: { column_name: string | null, comment: string | null }[]
}

/** Reads the privileges and comments of the previous table or materialized view (before rebuilding or DROP) */
export const ReadRelationGrants = async (client: pgClient, oid: string): Promise<RelationGrants> => ({
    acl: await Rows<RelationGrants["acl"][number]>(ACL_SQL, [oid], client) ?? [],
    comments: (await Rows<RelationGrants["comments"][number]>(COMMENT_SQL, [oid], client) ?? []).filter(c => c.comment !== null),
})

const grantAcl = async (
    exec: (sql: string, values?: unknown[]) => Promise<unknown>, ref: string, known: Set<string>, acl: RelationGrants["acl"],
) => {
    for (const a of acl) {
        if (!GRANTABLE_PRIVILEGES.includes(a.privilege_type)) { continue }
        if (a.column_name !== null && !known.has(a.column_name)) { continue }
        const target = a.column_name === null ? a.privilege_type : `${a.privilege_type} (${q(a.column_name)})`
        await exec(`GRANT ${target} ON ${ref} TO ${granteeSql(a.grantee)}${a.is_grantable ? " WITH GRANT OPTION" : ""}`)
    }
}

/**
 * Puts them back on the new relation. ref is a quoted "schema.name", kind is the COMMENT ON kind, columns are the new relation's
 * columns (privileges and comments of missing columns are dropped). exec runs on a client switched to the effective role (returns rows).
 * First revokes every non-owner privilege on the new relation (default privileges).
 */
export const ApplyRelationGrants = async (
    exec: (sql: string, values?: unknown[]) => Promise<unknown>, ref: string, kind: "TABLE" | "MATERIALIZED VIEW", columns: string[], grants: RelationGrants,
) => {
    const fresh = (await exec(NEW_GRANTEES_SQL, [ref]) as { grantee: string | null }[] | null) ?? []
    for (const { grantee } of fresh) {
        // REVOKE ALL on a table also removes column privileges. Materialized views also use the ON TABLE form for GRANT / REVOKE
        await exec(`REVOKE ALL ON ${ref} FROM ${granteeSql(grantee)}`)
    }
    const known = new Set(columns)
    await grantAcl(exec, ref, known, grants.acl)
    for (const c of grants.comments) {
        if (c.column_name === null) {
            await exec(`COMMENT ON ${kind} ${ref} IS ${pg.escapeLiteral(c.comment!)}`)
        } else if (known.has(c.column_name)) {
            await exec(`COMMENT ON COLUMN ${ref}.${q(c.column_name)} IS ${pg.escapeLiteral(c.comment!)}`)
        }
    }
}

/**
 * Re-grants only the previous privileges whose grantee is grantee. When the owner is set back to the previous owner after a rebuild
 * (ALTER ... OWNER TO), explicit privileges of the rebuilding role (the effective role that was the new owner) were absorbed into the
 * owner entry during ApplyRelationGrants, and moving the owner rewrites them as the owner's, so they disappear (NOINHERIT members
 * lose read access). Call after setting the owner back.
 */
export const ReapplyRelationGrantsTo = async (
    exec: (sql: string, values?: unknown[]) => Promise<unknown>, ref: string, columns: string[], grants: RelationGrants, grantee: string,
) => grantAcl(exec, ref, new Set(columns), grants.acl.filter(a => a.grantee === grantee))
