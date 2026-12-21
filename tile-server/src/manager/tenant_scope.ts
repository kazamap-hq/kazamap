import _ from "ansuko"
import { CurrentTenant, DEFAULT_TENANT } from "kazamap-shared/helpers/db"
import { TenantTargetTag } from "./servers"

/**
 * SECURITY (tenant isolation): the tenant mark put into Redis keys, jobIds, LocalFS paths and so on.
 * - The default tenant (db.yaml) has no mark (plain keys and paths). Tenants (servers.yaml) use `@<tenant>`
 * - `@` never appears in tenant names (`^[a-z0-9][a-z0-9_-]{0,39}$`) or layer_ids (`[A-Za-z0-9_-]`), so keys and paths never collide
 *   with the default tenant's or another tenant's (the `@a` prefix never collides with `@ab` because a separator follows)
 * - Throws outside a tenant context (after RequireTenantContext): fail closed, never fall back to the default tenant's keys.
 *   When changing: keep the mark character out of the tenant name and layer_id character sets
 */
export const TenantMark = (): string | null => {
    const tenant = CurrentTenant()
    if (!tenant) {
        throw new Error(_.jsonStringify({ position: "TENANT_SCOPE", reason: "tenant_context_missing", message: "a tenant-scoped key was built outside a tenant context" }))
    }
    return tenant === DEFAULT_TENANT ? null : `@${tenant}`
}

/** The key prefixed with the current tenant's mark (unchanged for the default tenant). sep separates the mark from the key */
export const TenantScopedKey = (key: string, sep = ":"): string => {
    const mark = TenantMark()
    return mark ? `${mark}${sep}${key}` : key
}

/** Path segments to add: none for the default tenant, one `@<tenant>` segment for a tenant */
export const TenantPathSegments = (): string[] => {
    const mark = TenantMark()
    return mark ? [mark] : []
}

/**
 * SECURITY (tenant isolation, caches): the mark for caches (layer metadata in Redis, tiles in LocalFS and memory, tiles being built).
 * For a tenant it is `@<tenant>~<connection tag>` (TenantTargetTag: the first 16 characters of the SHA-256 of host, port, database
 * and system_schema). With the name alone, changing a tenant's connection under the same name (restart, a new task, a remove
 * reload followed by an add reload, a write-back from a request that arrived during removal) would reuse the old DB's metadata
 * (SQL, cache_table, pg_role) and tiles with the new DB. A different connection now gives different keys by construction.
 * Output, PMTiles and COG paths (public URLs, file_path of rows) and jobIds keep TenantMark, which does not change with the
 * connection; jobs are protected by tenant_target.
 * null for the default tenant (plain keys and paths; changing its connection with PUT /setup drops everything).
 */
export const TenantCacheMark = (): string | null => {
    const mark = TenantMark()
    if (!mark) { return null }
    const tag = TenantTargetTag(mark.slice(1))
    return tag ? `${mark}~${tag}` : mark
}

/** A cache key, prefixed with TenantCacheMark (unchanged for the default tenant) */
export const TenantCacheScopedKey = (key: string, sep = ":"): string => {
    const mark = TenantCacheMark()
    return mark ? `${mark}${sep}${key}` : key
}

/** Cache path segments to add: none for the default tenant, one `@<tenant>~<connection tag>` segment for a tenant */
export const TenantCachePathSegments = (): string[] => {
    const mark = TenantCacheMark()
    return mark ? [mark] : []
}

/**
 * Where the settings live, for log messages: db.yaml for the default tenant, the tenant in servers.yaml otherwise.
 * Startup checks run per tenant, so the logs say which tenant they are about.
 */
export const ConfigLabel = (): string => {
    const mark = TenantMark()
    return mark ? `servers.yaml tenant "${mark.slice(1)}"` : "db.yaml"
}
