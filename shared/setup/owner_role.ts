// Default of the owner role (system_role) and checks of system schema names (see the description in shared/helpers/owner_role.ts).
// Used by the API, tile-server and the web UI, so it must not depend on Node APIs

/** The owner role written in the config (whitespace only counts as absent) */
export const ExplicitOwnerRole = (config: { system_role?: unknown }): string | undefined =>
    typeof config.system_role === "string" && config.system_role.trim() ? config.system_role.trim() : undefined

/**
 * Default owner role. Needed only when the admin user and the app user are separate (su_user is set and differs from user).
 * The written one if any, otherwise the schema's name (an existing database's default schema is kazamap_<6 digits>, so it does not
 * collide with other instances).
 * Without separate users it is undefined even if written (setup's check reports db_owner_role_needs_separate_user). Creating the
 * owner-role layout without separate users would leave no way to upgrade: migrate does not run at startup, and --su-user cannot be
 * given the app user that is also the admin user.
 * undefined for public, whose owner cannot be changed (setup rejects public as system_schema: db_system_schema_public, IsPublicSchema).
 */
export const EffectiveOwnerRole = (config: { system_role?: unknown, system_schema?: unknown, su_user?: unknown, user?: unknown }, defaultSchema: string): string | undefined => {
    const separated = !!config.su_user && config.su_user !== config.user
    if (!separated) { return undefined }
    const explicit = ExplicitOwnerRole(config)
    if (explicit) { return explicit }
    const schema = (typeof config.system_schema === "string" && config.system_schema.trim()) || defaultSchema
    return schema.toLowerCase() !== "public" ? schema : undefined
}

/** Whether the admin user and the app user are separate */
export const IsSeparatedUser = (config: { su_user?: unknown, user?: unknown }) => !!config.su_user && config.su_user !== config.user

/**
 * SECURITY (search_path): whether system_schema is public (case-insensitive). public belongs to the user and others may be able to
 * CREATE in it. kazamap's SQL calls its own functions qualified with system_schema, so an overload placed there with better-matching
 * argument types would be called with the privileges of kazamap's connecting role. Setup (API, tile-server, web UI) rejects it.
 */
export const IsPublicSchema = (schema: unknown): boolean => typeof schema === "string" && schema.trim().toLowerCase() === "public"

/**
 * SECURITY (search_path, identifiers): whether the name is special in search_path or reserved by PG (`$user`, names starting with
 * `pg_` such as pg_temp and pg_catalog, information_schema). `$user` and `pg_temp` stay special in search_path even when quoted
 * (the login user's schema or the temp schema), and a qualified `pg_temp.` name means the session's temp schema. Setup rejects them like public.
 * Names containing ' " $ % \ ` or control characters are rejected too: migrate's SQL expands the name raw in places
 * ('${schema}' strings, $do$ dollar quoting, RAISE's % format), and these characters would break the DO block or change its meaning.
 * When changing: keep every character that migrate expands raw rejected here.
 */
export const IsReservedSchemaName = (schema: unknown): boolean =>
    typeof schema === "string" && (/^(\$user|pg_.*|information_schema)$/i.test(schema.trim()) || /['"$%\\`\u0000-\u001f\u007f]/.test(schema))

/**
 * Whether system_schema exceeds PG's identifier length (63 bytes). PG would truncate it to 63 bytes, so the places where kazamap
 * excludes it by name (SystemSchemas: import targets, the query tab's catalog, the privileges view; compared as text) would not
 * match the real schema name. Setup reports an error. tile-server's system_schema must be shorter by `_cache`
 * (TileSystemSchemaTooLong in shared/helpers/schema_acl.ts).
 */
export const SchemaNameTooLong = (schema: unknown): boolean =>
    typeof schema === "string" && new TextEncoder().encode(schema.trim()).length > 63

/**
 * SECURITY (identifiers): whether system_prefix uses only allowed characters (letters, digits and _; may be empty). migrate's SQL
 * expands ${prefix} unquoted into trigger and index names, so symbols or spaces would break migrate. Setup reports an error.
 */
export const IsValidSystemPrefix = (prefix: unknown): boolean =>
    prefix === undefined || prefix === null || (typeof prefix === "string" && /^[A-Za-z0-9_]*$/.test(prefix))
