import { First } from "kazamap-shared/helpers/db"
import { WithUserVersionLock } from "@src/manager/user_version"

// The user's own language (users.default_locale).
/**
 * Adds a version of users with a new default_locale (users is append-only; PUT /auth/locale).
 * The version is copied from the latest row within the same statement (same reason as SetExportGrant in export_access.ts: a password
 * change or delete version written in between is not rolled back). No version is added if the user was deleted or the value is already
 * the same. "not_found" if the user does not exist.
 */
export const SetUserLocale = async (uid: string, locale: string | null): Promise<true | "not_found"> => {
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $1, t.properties, t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, t.role, t.pg_role, t.pg_roles, t.sql_write, $2, t.disabled_at
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL AND t.default_locale IS DISTINCT FROM $2::text
         RETURNING uid`,
        [uid, locale], client,
    ))
    if (inserted) { return true }
    const exists = await First(`SELECT 1 AS found FROM $T{users_live} WHERE uid = $1`, [uid])
    return exists ? true : "not_found"
}

/** The user's own language (users_live.default_locale; null if unset or the user does not exist). GET /auth/locale */
export const UserLocaleOf = async (uid: string): Promise<string | null> =>
    (await First<{ default_locale: string | null }>("SELECT default_locale FROM $T{users_live} WHERE uid = $1", [uid]))?.default_locale ?? null
