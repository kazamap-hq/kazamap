import { randomBytes } from "node:crypto"
import _ from "ansuko"
import { AdvisoryLockArgs, Client, First, GetSqlMode, Query, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { ACCESS_ROLES, type SqlAccess } from "kazamap-shared/types/queries"
import type { AppConfig } from "kazamap-shared/types/setup"
import { API_KEY_LABEL_MAX, API_KEY_MAX_PER_USER, API_KEY_PREFIX, type ApiKeyErrorReason, type ApiKeyItem, type CreateApiKeyRequest, type CreateApiKeyResult } from "kazamap-shared/types/api_keys"
import type { User } from "@src/gateway/auth"
import { LOCAL_ADMIN_PROVIDER } from "@src/manager/local_admin"
import { sha256sum } from "@src/manager/util"
import { RoleUnchosen } from "@src/manager/role_conn"

/**
 * API keys. Sent as `Authorization: Bearer kz_...`; AuthGateway looks them up with FindApiKeyOwner.
 *
 * - A key is `kz_` + 32 random bytes (base64url). The api_key column holds only the SHA-256 (hex); the raw key is returned once,
 *   in the response that issues it.
 * - The label and the key's first characters (to tell keys apart) live in properties (no extra columns).
 * - use_role: a key is fixed to that role (the current role at creation, or the role in the body). When the role is removed from
 *   the owner's allowed roles, the key gets 401 (the key is kept). Keys with NULL use_role run as the owner's default role.
 *   In strict mode a key cannot be created without a role (role_required).
 * - Revoking adds a version with deleted_at (as in the other tables).
 * - local-admin (break-glass) never has keys: issuing is rejected, and lookups skip keys whose owner is local-admin.
 * - sql_write: whether this key may write in the query tab. Chosen at creation (default: no). Only allowed when the creator can
 *   write now (sql_write_not_allowed). A key can write only when the owner can write and this key allows it (AuthGateway decides
 *   User.sqlWrite from both). In strict mode the same flag means "this key may use write endpoints": PUT, POST, DELETE and PATCH
 *   with a key without it get 403 from the router (ApiKeyWriteDenied; read-only endpoints are marked readOnly in ServiceOptions).
 *   In strict mode anyone can set it (what the key can write is decided by its role's GRANTs). The column keeps the name sql_write.
 *
 * SECURITY (authentication):
 * - Expiry is also checked with now() on lookup: _live is a materialized view, so a key that expired after a REFRESH stays there
 *   until the next REFRESH. When changing: keep ALIVE_SQL in every query.
 * - api_key.access (app.yaml): the API roles that may use keys (same shape as ai.mcp_oauth.access). Users outside it cannot create
 *   keys (POST gets 403 api_key_not_allowed), and AuthGateway rejects their existing keys with 403 api_key_not_allowed (the keys are
 *   kept and work again if the setting is changed back). Checked on every request with the owner's current role, so changes to the
 *   setting or the role take effect at once. Listing and revoking are not blocked, so users can clean up the keys they have left.
 * - Per-user limit on the number of keys (API_KEY_MAX_PER_USER in shared/types/api_keys.ts). DoS is handled upstream, but rows
 *   growing without limit in the database is a separate concern, so a small limit is kept here. Counting and inserting run one at
 *   a time per owner under an advisory lock.
 */

/** Number of random bytes */
const KEY_BYTES = 32
/** Length of the raw key kept in properties.prefix (`kz_` + 4 characters) */
const PREFIX_LENGTH = API_KEY_PREFIX.length + 4

export type ApiKeyError = ApiKeyErrorReason

interface ApiKeyRow {
    uid: string
    user_uid: string
    properties: { label?: unknown, prefix?: unknown } | null
    created_at: Date
    expires_at: Date | null
    use_role: string | null
    sql_write: boolean
}

const itemOf = (row: ApiKeyRow): ApiKeyItem => ({
    uid: row.uid.trim(),
    user_uid: row.user_uid.trim(),
    label: typeof row.properties?.label === "string" ? row.properties.label : "",
    prefix: typeof row.properties?.prefix === "string" ? row.properties.prefix : "",
    created_at: new Date(row.created_at).toISOString(),
    expires_at: row.expires_at ? new Date(row.expires_at).toISOString() : null,
    role: row.use_role ?? null,
    sql_write: row.sql_write === true,
})

/** Keys still alive (not revoked, not expired). The live view judges expiry at REFRESH time, so it is checked again with now() here */
const ALIVE_SQL = "COALESCE(expires_at, 'infinity'::timestamptz) > now()"

// $1 = owner
const LIST_SQL = `
SELECT uid, user_uid, properties, created_at, expires_at, use_role, sql_write
FROM $T{user_api_keys_live}
WHERE user_uid = $1 AND ${ALIVE_SQL}
ORDER BY created_at DESC, uid
`

// $1 = SHA-256 of the key, $2 = the local-admin provider (keys owned by local-admin never match)
const FIND_SQL = `
SELECT k.uid, k.user_uid, k.use_role, k.sql_write FROM $T{user_api_keys_live} AS k
WHERE k.api_key = $1 AND ${ALIVE_SQL}
  AND NOT EXISTS (SELECT 1 FROM $T{users_live} AS u WHERE u.uid = k.user_uid AND u.provider = $2)
`

// $1 = uid
const ONE_SQL = `
SELECT uid, user_uid, properties, created_at, expires_at, use_role, sql_write
FROM $T{user_api_keys_live}
WHERE uid = $1 AND ${ALIVE_SQL}
`

// $1 = owner
const COUNT_SQL = `SELECT COUNT(1)::int AS n FROM $T{user_api_keys_live} WHERE user_uid = $1 AND ${ALIVE_SQL}`

// $1 = writer, $2 = owner, $3 = SHA-256, $4 = properties, $5 = expiry, $6 = use_role, $7 = sql_write
const INSERT_SQL = `
INSERT INTO $T{user_api_keys} (created_user_uid, user_uid, api_key, properties, expires_at, use_role, sql_write)
VALUES ($1, $2, $3, $4, $5, $6, $7)
RETURNING uid, user_uid, properties, created_at, expires_at, use_role, COALESCE(sql_write, false) AS sql_write
`

// The revoking version (copies the latest version and sets deleted_at). $1 = uid, $2 = who revoked it.
// Copied from the table's latest version, not from live: the INSERT trigger cannot REFRESH live within the same statement (55006). Same as maps.
const DELETE_SQL = `
INSERT INTO $T{user_api_keys} (uid, created_user_uid, deleted_at, properties, tags, expires_at, user_uid, api_key, use_role, sql_write)
SELECT uid, $2, clock_timestamp(), properties, tags, expires_at, user_uid, api_key, use_role, sql_write
FROM $T{user_api_keys} WHERE uid = $1
ORDER BY created_at DESC, id DESC
LIMIT 1
`

/** api_key.access in app.yaml (user when omitted or unknown; CheckAppConfig in setup rejects unknown values) */
export const ApiKeyAccessSetting = (): SqlAccess => {
    const v = (GetConfig<AppConfig>("app") || {}).api_key?.access
    return v && Object.hasOwn(ACCESS_ROLES, v) ? v : "user"
}

/** Whether a user with this API role may use API keys (api_key.access) */
export const ApiKeyAllowedRole = (role: string | undefined): boolean =>
    (ACCESS_ROLES[ApiKeyAccessSetting()] as string[]).includes(role ?? "guest")

/**
 * Whether the user's own key list and revoke are shown (apiKeysVisible of GET /auth/me; the section in My account).
 * Not for key requests, guests or local-admin.
 */
export const CanListApiKeys = (user: User | undefined): boolean =>
    !!user?.uid && !user.isApi && !["guest"].includes(user.role) && user.provider !== LOCAL_ADMIN_PROVIDER

/**
 * Whether the user may issue keys (apiKeyIssuable of GET /auth/me; the create button and the curl example).
 * Users who may list keys and whose role is allowed by api_key.access.
 */
export const CanIssueApiKey = (user: User | undefined): boolean => CanListApiKeys(user) && ApiKeyAllowedRole(user?.role)

/** Whether a token looks like an API key (starts with `kz_`), to tell it from a JWT (`eyJ`) */
export const IsApiKey = (token: string) => token.startsWith(API_KEY_PREFIX)

/**
 * The key owner's uid (null if the key is unknown, revoked or expired). keyUid is the key's own uid (tells keys apart in the audit log;
 * not the raw key or its hash). sqlWrite is whether this key allows query tab writes (whether the owner can write is checked separately).
 * SECURITY (authentication): keys owned by local-admin never match. When changing: keep hashing before lookup and the expiry check.
 */
export const FindApiKeyOwner = async (key: string): Promise<{ uid: string, keyUid: string, useRole: string | null, sqlWrite: boolean } | null> => {
    const row = await First<{ uid: string, user_uid: string | null, use_role: string | null, sql_write: boolean | null }>(FIND_SQL, [sha256sum(key), LOCAL_ADMIN_PROVIDER])
    const uid = row?.user_uid?.trim()
    return uid ? { uid, keyUid: row!.uid.trim(), useRole: row?.use_role ?? null, sqlWrite: row?.sql_write === true } : null
}

/** Live keys of a user, newest first */
export const ListApiKeys = async (userUid: string): Promise<ApiKeyItem[]> =>
    ((await Rows<ApiKeyRow>(LIST_SQL, [userUid])) ?? []).map(itemOf)

/** One key (live keys only) */
export const GetApiKey = async (uid: string): Promise<ApiKeyItem | null> => {
    const row = await First<ApiKeyRow>(ONE_SQL, [uid])
    return row ? itemOf(row) : null
}

/** Validates the body. The expiry must be in the future (omitted or null means no expiry) */
const parseRequest = (data: unknown): { label: string, expiresAt: Date | null, sqlWrite: boolean } | ApiKeyError => {
    const body = (data ?? {}) as CreateApiKeyRequest
    const label = body.label ?? ""
    if (typeof label !== "string" || label.length > API_KEY_LABEL_MAX) { return "invalid_label" }
    if (!_.isNil(body.sql_write) && typeof body.sql_write !== "boolean") { return "invalid_sql_write" }
    const sqlWrite = body.sql_write === true
    if (body.expires_at === undefined || body.expires_at === null) { return { label: label.trim(), expiresAt: null, sqlWrite } }
    if (typeof body.expires_at !== "string") { return "invalid_expires_at" }
    const expiresAt = new Date(body.expires_at)
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) { return "invalid_expires_at" }
    return { label: label.trim(), expiresAt, sqlWrite }
}

/** Issues a key. The raw key appears only in the response's key. ownerUid is the key owner (currently always the user themselves), byUid the writer */
/**
 * owner carries the owner's allowed roles and current role (pgRoles, pgRole of User). The key's role is the body's role (must be among
 * the allowed roles) or the current role. canWriteSql is whether the creator can write in the query tab now (CanWriteSql).
 * SECURITY (authorization): users who cannot write cannot create a key that allows writes (sql_write_not_allowed), and the role must be
 * one the owner may use. When changing: do not let a key carry more than its creator has.
 */
export const CreateApiKey = async (
    ownerUid: string, byUid: string, data: unknown, owner: { role?: string, pgRoles?: string[], pgRole?: string }, { canWriteSql = false }: { canWriteSql?: boolean } = {},
): Promise<CreateApiKeyResult | ApiKeyError> => {
    const req = parseRequest(data)
    if (typeof req === "string") { return req }
    if (req.sqlWrite && !canWriteSql) { return "sql_write_not_allowed" }
    const asked = (data as CreateApiKeyRequest | null)?.role
    if (!_.isNil(asked) && (typeof asked !== "string" || !(owner.pgRoles ?? []).includes(asked))) { return "invalid_role" }
    const useRole = asked ?? owner.pgRole ?? null
    // Even in simple mode, a regular user who has not chosen a role cannot create a key without a role (it would run as the connection role)
    if (!useRole && (GetSqlMode() === "strict" || RoleUnchosen(owner.role, null, owner.pgRoles))) { return "role_required" }

    const key = API_KEY_PREFIX + randomBytes(KEY_BYTES).toString("base64url")
    const properties = { label: req.label, prefix: key.slice(0, PREFIX_LENGTH) }

    const client = await Client(true)
    try {
        // Count and insert one at a time per owner (the lock is released when the transaction ends)
        const lock = AdvisoryLockArgs(`api_keys:${ownerUid}`)
        await Query({ text: `SELECT pg_catalog.pg_advisory_xact_lock(${lock.sql})`, values: lock.values }, client)
        const count = await First<{ n: number }>(COUNT_SQL, [ownerUid], client)
        if ((count?.n ?? 0) >= API_KEY_MAX_PER_USER) { return "too_many_keys" }
        const row = await First<ApiKeyRow>(INSERT_SQL, [byUid, ownerUid, sha256sum(key), JSON.stringify(properties), req.expiresAt, useRole, req.sqlWrite], client)
        await Query({ text: "COMMIT" }, client)
        return { ...itemOf(row!), key }
    } finally {
        // Does nothing if already committed
        await RollbackAndRelease(client)
    }
}

/**
 * Revokes a key (adds a version with deleted_at). key is a live one from GetApiKey.
 * SECURITY (authorization): the caller must check that the requester owns the key.
 */
export const RevokeApiKey = async (key: ApiKeyItem, byUid: string): Promise<void> => {
    await Query({ text: DELETE_SQL, values: [key.uid, byUid] })
}
