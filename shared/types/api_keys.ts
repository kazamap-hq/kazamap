/**
 * API key types. Sent as `Authorization: Bearer kz_...`. A key has the same privileges as its owner.
 */

/** Prefix of API keys (tells them apart from a JWT, which starts with `eyJ`) */
export const API_KEY_PREFIX = "kz_"

/**
 * Number of keys (not revoked or expired) one user can hold. DoS protection is left to the upstream layer, but unbounded growth of DB rows is a separate
 * concern, so a small limit is set. Beyond it, POST /auth/api_key returns 409 too_many_keys.
 */
export const API_KEY_MAX_PER_USER = 20

/** Maximum length of a label */
export const API_KEY_LABEL_MAX = 100

/** One row of GET /auth/api_keys (the raw key and the hash are never returned) */
export interface ApiKeyItem {
    uid: string
    /** Owner */
    user_uid: string
    label: string
    /** Start of the raw key (`kz_` plus 4 characters). Only identifies which key it is. */
    prefix: string
    created_at: string
    /** null means no expiry */
    expires_at: string | null
    /** Role this key uses (use_role). null means the owner's default role (keys made by earlier versions). */
    role: string | null
    /**
     * Whether this key may write. In simple mode: writing in the query tab (effective only when the owner can write too).
     * In strict mode: write endpoints (row edits, table metadata, layers, maps, imports, and so on). A key without it gets 403 api_key_write_not_allowed.
     */
    sql_write: boolean
}

/** Body of POST /auth/api_key */
export interface CreateApiKeyRequest {
    label?: string
    /** ISO 8601. Omitted or null means no expiry. */
    expires_at?: string | null
    /** Role for this key (chosen from the roles the owner may use; the current role when omitted) */
    role?: string | null
    /** Whether this key may write (sql_write of ApiKeyItem). Not allowed when omitted. In simple mode, true only if the creator can write in the query tab now. */
    sql_write?: boolean
}

/** Response of POST /auth/api_key. key (the raw key) is returned only this once. */
export interface CreateApiKeyResult extends ApiKeyItem {
    key: string
}

export type ApiKeyErrorReason =
    | "invalid_label"
    | "invalid_role"
    | "role_required"
    | "invalid_expires_at"
    | "invalid_sql_write"
    /** In simple mode, a key that may write can be created only by someone who can write in the query tab now */
    | "sql_write_not_allowed"
    | "too_many_keys"
    | "not_found"
    | "forbidden"
    | "api_key_not_allowed"
    /** local-admin (break-glass) cannot hold keys */
    | "local_admin_not_allowed"
