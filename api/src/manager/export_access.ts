import _ from "ansuko"
import { Client, First, Query, RollbackAndRelease } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import type { AppConfig } from "kazamap-shared/types/setup"
import type { UserRole } from "kazamap-shared/types/auth"
import { EXPORT_ACCESS_VALUES, type ExportAccess } from "kazamap-shared/types/layers"
import { ForgetUserRole, type User } from "@src/gateway/auth"
import { WithUserVersionLock } from "@src/manager/user_version"

// Who may seed tiles and export (PMTiles and the like).
//
// tile-server does not know users (its admin side only has TILE_SERVER_API_KEY), so api decides who is allowed and calls tile-server
// only for them.
// - export.access in app.yaml (same values as sql_access, plus granted). admin when omitted.
// - granted: admins, plus users an admin granted it to. The grant is properties.export_granted in users (kept as a user attribute).
// - access per destination: access in tile-server's destinations.yaml (same values; admin when omitted or unknown).
//   A seed with a destination must pass both export.access and the destination's access (CanUseDestination).
//
// Data export (xlsx, CSV, geo formats) has the same shape with separate settings: data_export.access in app.yaml (user when omitted),
// granted by properties.data_export_granted in users (a separate flag from export_granted for seeds and PMTiles).
//
// SECURITY (authorization):
// - The grant is read from users_live on every check (not cached with the role in LoadUserRole), so revoking takes effect at once
//   (seeds are not called often).
// - Even with granted, a grant has no effect for guests (only for the user or admin role).
// - Grant flag keys are only the fixed strings in GRANT_KEYS (they are embedded in SQL, so never take them from outside).

/** For each export.access value, the API roles allowed without a grant */
const EXPORT_ROLES: Record<ExportAccess, UserRole[]> = {
    none: [],
    admin: ["admin"],
    user: ["user", "admin"],
    granted: ["admin"],
}
/** With granted, the roles allowed when granted */
const GRANTABLE_ROLES: UserRole[] = ["user"]

/** export.access in app.yaml (seeds, PMTiles). admin when omitted or unknown */
export const ExportAccessSetting = (): ExportAccess => {
    const v = (GetConfig<AppConfig>("app") || {}).export?.access
    return v && EXPORT_ACCESS_VALUES.includes(v) ? v : "admin"
}

/** Access for data export (data_export.access in app.yaml). user when omitted or unknown */
export const DataExportAccessSetting = (): ExportAccess => {
    const v = (GetConfig<AppConfig>("app") || {}).data_export?.access
    return v && EXPORT_ACCESS_VALUES.includes(v) ? v : "user"
}

/** Grant flags (keys in users' properties). export: seeds and PMTiles; data_export: data export */
const GRANT_KEYS = { export: "export_granted", data_export: "data_export_granted" } as const
type GrantKind = keyof typeof GRANT_KEYS

const grantedSql = (kind: GrantKind) => `COALESCE((properties::jsonb -> '${GRANT_KEYS[kind]}') = 'true'::jsonb, false)`
const EXPORT_GRANTED_SQL = grantedSql("export")

/** Whether access allows this user (shared by export.access, destination access and data_export.access; kind picks the grant flag) */
const canAccess = async (user: User | undefined, access: ExportAccess, kind: GrantKind = "export"): Promise<boolean> => {
    const role = user?.role ?? "guest"
    if (EXPORT_ROLES[access].includes(role)) { return true }
    if (access !== "granted" || !user?.uid || !GRANTABLE_ROLES.includes(role)) { return false }
    const row = await First<{ granted: boolean }>(`SELECT ${grantedSql(kind)} AS granted FROM $T{users_live} WHERE uid = $1`, [user.uid])
    return row?.granted === true
}

/** Whether this user may seed and export (export.access and grant). API keys get the same as their owner (used to generate cURL) */
export const CanExport = (user: User | undefined): Promise<boolean> => canAccess(user, ExportAccessSetting())

/**
 * Access per destination (access in tile-server's GET /destinations). admin when omitted or unknown (same default as tile-server).
 * Checked in addition to CanExport (the caller checks both).
 */
export const CanUseDestination = (user: User | undefined, access: unknown): Promise<boolean> =>
    canAccess(user, EXPORT_ACCESS_VALUES.includes(access as ExportAccess) ? access as ExportAccess : "admin")

/** Whether this user may export data (xlsx, CSV, geo formats; data_export.access and grant). API keys get the same as their owner */
export const CanDataExport = (user: User | undefined): Promise<boolean> => canAccess(user, DataExportAccessSetting(), "data_export")

/** Grant expressions for the list (GET /users) */
export const EXPORT_GRANTED_COLUMN = `${EXPORT_GRANTED_SQL} AS export_granted, ${grantedSql("data_export")} AS data_export_granted`

/**
 * PUT /users/:uid/export_grant (admin) and PUT /users/:uid/data_export_grant (kind = data_export). Adds a version with the grant flag
 * changed (users is append-only). Adds nothing if the value does not change.
 * The version is copied from the latest row within the same statement (from the table's latest version, since
 * INSERT ... SELECT FROM users_live fails on the refresh trigger; same as deleting map_layers).
 * Reading and writing in separate statements would write back an old password_hash if a password change version came in between,
 * so they are not split.
 * SECURITY (authorization): the check and the write are one statement. With a separate check on users_live, an invitation
 * cancellation (a deleted_at version) in between would be copied as a version without deleted_at, bringing the cancelled user back.
 * Nothing is added when the user is deleted or the value is unchanged.
 * A race remains with a password change at the same instant over whose created_at is later (reading inside the statement narrows the
 * window to one INSERT; the password change side copies within one statement too, in WritePasswordVersion).
 */
export const SetExportGrant = async (uid: string, granted: boolean, adminUid: string | undefined, kind: GrantKind = "export"): Promise<true | "not_found"> => {
    const key = GRANT_KEYS[kind]
    const inserted = await WithUserVersionLock(uid, client => First<{ uid: string }>(
        `INSERT INTO $T{users} (uid, created_user_uid, properties, tags, status, provider, subject, email, password_hash, display_name, role, pg_role, pg_roles, sql_write, default_locale, disabled_at)
         SELECT t.uid, $2, (COALESCE(t.properties::jsonb, '{}'::jsonb) - '${key}' || $3::jsonb)::json,
                t.tags, t.status, t.provider, t.subject, t.email, t.password_hash, t.display_name, t.role, t.pg_role, t.pg_roles, t.sql_write, t.default_locale, t.disabled_at
         FROM (SELECT * FROM $T{users} WHERE uid = $1 ORDER BY created_at DESC, id DESC LIMIT 1) t
         WHERE t.deleted_at IS NULL AND (SELECT ${grantedSql(kind)} FROM (SELECT t.properties) p) IS DISTINCT FROM $4::boolean
         RETURNING uid`,
        [uid, adminUid ?? null, JSON.stringify(granted ? { [key]: true } : {}), granted], client,
    ))
    if (!inserted) {
        // Nothing added: the user is gone (deleted) or already has this value
        const exists = await First(`SELECT 1 AS found FROM $T{users_live} WHERE uid = $1`, [uid])
        return exists ? true : "not_found"
    }
    ForgetUserRole(uid)
    return true
}

/** Whether data is the body of PUT /users/:uid/export_grant ({ granted: boolean }). A revoking version removes export_granted from properties */
export const IsExportGrantBody = (data: unknown): data is { granted: boolean } =>
    _.isPlainObject(data) && typeof (data as { granted?: unknown }).granted === "boolean"
