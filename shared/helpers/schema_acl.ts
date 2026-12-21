import _ from "ansuko"
import pg from "pg"
import { IsPublicSchema } from "../setup/owner_role"
import { First, GetAdminUserName, GetSystemSchemaName, ValidConfig } from "./db"

// SECURITY (privileges): finds roles that can CREATE in kazamap's system schema, and warns about them at startup.
// Objects placed there could be called from kazamap's SQL with kazamap's database role.

/**
 * SQL fragment: names (text[]) of roles other than the owner and superusers that can CREATE in schema n
 * (n is an alias of pg_namespace), PUBLIC included.
 * Only GRANTs written in the ACL are seen (members of the owner role are not counted). A NULL nspacl (the default) means owner only, so empty.
 * Functions and operators are qualified with pg_catalog, so the result does not depend on the connection's search_path.
 */
export const SCHEMA_CREATORS_SQL = `ARRAY(
    SELECT CASE WHEN a.grantee OPERATOR(pg_catalog.=) 0::oid THEN 'PUBLIC' ELSE pg_catalog.pg_get_userbyid(a.grantee)::text END
      FROM pg_catalog.aclexplode(n.nspacl) a
      LEFT JOIN pg_catalog.pg_roles r ON r.oid OPERATOR(pg_catalog.=) a.grantee
     WHERE a.privilege_type OPERATOR(pg_catalog.=) 'CREATE'::text
       AND a.grantee OPERATOR(pg_catalog.<>) n.nspowner
       AND NOT COALESCE(r.rolsuper, false))`

/**
 * SQL fragment: names (text[]) of login roles that are members of the owner role of schema n
 * (with INHERIT, with INHERIT FALSE and only SET, or NOINHERIT login roles).
 * They can CREATE with the owner's privileges, by SET ROLE if needed. 'MEMBER' is checked rather than 'USAGE',
 * which would miss SET-only members and NOINHERIT login roles.
 * If the owner is pg_database_owner, the database owner is included too. Excluded: superusers, the owner itself,
 * the user of this connection (kazamap itself), and $2 (name[]: the admin user in db.yaml, to whom setup grants the owner role,
 * and kazamap's other connection users passed by the caller).
 * Needed in addition to SCHEMA_CREATORS_SQL, which sees only ACL GRANTs and misses roles granted the owner role later.
 */
export const SCHEMA_OWNER_MEMBERS_SQL = `ARRAY(
    SELECT r.rolname::text
      FROM pg_catalog.pg_roles r
     WHERE r.rolcanlogin AND NOT r.rolsuper
       AND r.oid OPERATOR(pg_catalog.<>) n.nspowner
       AND r.rolname OPERATOR(pg_catalog.<>) SESSION_USER
       AND r.rolname OPERATOR(pg_catalog.<>) ALL ($2::name[])
       AND pg_catalog.pg_has_role(r.oid, n.nspowner, 'MEMBER'::text)
     ORDER BY 1)`

/**
 * Name of the dedicated schema for tile-server's cache tables: tile-server's system schema + `_cache`.
 * SECURITY (privileges): cache tables are owned by pg_role, so pg_role gets CREATE on this schema. Granting CREATE on the system schema
 * instead would let pg_role place functions and operators there: tile-server's SQL calls its own functions qualified with the system
 * schema, so an overload whose argument types match better would run with the connection role's privileges. When changing: never put this schema on any kazamap connection's search_path.
 * It is also left out of the API's scan and schema list.
 */
export const TileCacheSchemaName = (tileSystemSchema: string): string => `${tileSystemSchema}_cache`

/** Longest system schema (in bytes) for which TileCacheSchemaName fits in PG's identifier length (63 bytes) */
export const TILE_SYSTEM_SCHEMA_MAX_BYTES = 63 - "_cache".length

/**
 * Returns the error message if the system schema is longer than TILE_SYSTEM_SCHEMA_MAX_BYTES (same message in setup, migrate
 * and at startup), otherwise undefined.
 * When too long, PG truncates the `_cache` name to 63 bytes. A system schema of exactly 63 bytes would give the same name,
 * so pg_role would get CREATE on the system schema itself. The name the API scan excludes (before truncation) would also not match pg_namespace.
 */
export const TileSystemSchemaTooLong = (schema: string): string | undefined =>
    Buffer.byteLength(schema) > TILE_SYSTEM_SCHEMA_MAX_BYTES ? `system_schema must be at most ${TILE_SYSTEM_SCHEMA_MAX_BYTES} bytes` : undefined

/**
 * SECURITY (privileges): at startup and after setup, warns loudly if anyone other than the owner and superusers can CREATE
 * in kazamap's system schema. Besides ACL GRANTs, roles that inherit the owner role's privileges (SCHEMA_OWNER_MEMBERS_SQL) are listed.
 * kazamap's search_path is pg_catalog, pg_temp only (KAZAMAP_SEARCH_PATH), but kazamap's SQL calls its own functions and operators
 * qualified with the system schema ($T{}), so a function or operator placed there with the same name and better-matching argument
 * types is called from kazamap's SQL with kazamap's connection role.
 * Checked by ACL, not by name, so shared schemas other than public are caught too. Only warns; startup goes on.
 * Setup no longer accepts public, so a configuration that still uses public is told how to move (the guide for existing databases).
 * name is the log heading (api / tile-server). Does nothing if the config or the schema cannot be read.
 * expectedMembers: kazamap's own other connection users not to list even if they are members of the owner role
 * (the API passes tile-server's connection user. Running tile-server as a separate user needs SET on the app user,
 * which reaches the owner through the app user, the same as this connection's user; warning about it would suggest
 * revoking a GRANT that is needed).
 * part: which warning to show. "creators" is public and ACL CREATE; "members" is members of the owner role.
 * The API shows "creators" first while it waits for tile-server's connection user, so unrelated warnings are not delayed.
 */
export const WarnSystemSchemaAcl = async (
    name: string, hint?: string, expectedMembers: string[] = [], part: "all" | "creators" | "members" = "all",
): Promise<void> => {
    if (!ValidConfig()) { return }
    const schema = _.swallow(() => GetSystemSchemaName())
    if (!schema) { return }
    if (part !== "members" && IsPublicSchema(schema)) {
        console.warn("[SECURITY]", `${name}: system_schema is "public", which is no longer supported. `
            + "Move kazamap's tables to their own schema (docs/guide/existing-db.md §5.3).")
    }
    const row = await _.swallow(() => First<{ creators: string[], members: string[], owner: string }>(
        `SELECT ${SCHEMA_CREATORS_SQL} AS creators, ${SCHEMA_OWNER_MEMBERS_SQL} AS members, pg_catalog.pg_get_userbyid(n.nspowner)::text AS owner
           FROM pg_catalog.pg_namespace n WHERE n.nspname OPERATOR(pg_catalog.=) $1::name`,
        [schema, _.compact([_.swallow(() => GetAdminUserName()), ...expectedMembers])]))
    if (!row) { return }
    if (part !== "members" && !_.isEmpty(row.creators)) {
        console.warn("[SECURITY]", `${name}: system_schema "${schema}" allows CREATE for ${row.creators.join(", ")}. `
            + "Functions and operators those roles place there can be called from kazamap's SQL with kazamap's database role. "
            + `Revoke it (e.g. REVOKE CREATE ON SCHEMA ${pg.escapeIdentifier(schema)} FROM ${row.creators.map(c => c === "PUBLIC" ? c : pg.escapeIdentifier(c)).join(", ")}).`
            + (hint ? ` ${hint}` : ""))
    }
    if (part !== "creators" && !_.isEmpty(row.members)) {
        console.warn("[SECURITY]", `${name}: ${row.members.join(", ")} inherit the privileges of "${row.owner}", the owner of system_schema "${schema}", `
            + "so they can CREATE there as the owner. Functions and operators placed there can be called from kazamap's SQL with kazamap's database role. "
            + `Unless intended, revoke the membership (e.g. REVOKE ${pg.escapeIdentifier(row.owner)} FROM ${row.members.map(m => pg.escapeIdentifier(m)).join(", ")}; `
            // The REVOKE above does not work for a member that reaches the owner through another role
            // (such as a user that can SET ROLE to the app user)
            + `for a role that reaches ${pg.escapeIdentifier(row.owner)} through another role, revoke that membership instead).`
            + (hint ? ` ${hint}` : ""))
    }
}
