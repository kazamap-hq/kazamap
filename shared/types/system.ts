// Response types of the system service

/**
 * GET /system/privileges: summary of the DB privileges of the effective role (users.pg_role ?? kazamap_app).
 *
 * Used to decide whether buttons such as "new table" in the web UI header are enabled.
 * It touches only the PostgreSQL catalogs (pg_roles / pg_namespace / has_*_privilege) and never the user's tables,
 * so it is cheap to call on every page load.
 */
export interface GetPrivilegesResult {
    /** Whether the effective role is a superuser (if true, ACLs are ignored and every operation is possible) */
    is_superuser: boolean
    /** Whether it has the CREATE DATABASE privilege (rolcreatedb) */
    can_create_database: boolean
    /** CREATE privilege on the connected DB = whether it can create new schemas (always true for a superuser) */
    can_create_schema: boolean
    /** Schemas other than kazamap's system schema where CREATE (creating tables) is possible */
    creatable_schemas: string[]
    /** Name of the effective role used for the check */
    effective_role: string
    /** Derived value: condition for enabling the new table button (superuser, or creatable_schemas is not empty) */
    can_create_table: boolean
}

/** One location of a config secret (GET /system/config_secrets; values are never included) */
export interface ConfigSecretLocation {
    /** Config file (such as db.yaml) */
    file: string
    /** Concrete path inside the file (for example notify.webhooks.0.token) */
    path: string
    /** plain: left as plain text. old_key: ciphertext of an old key. unreadable: ciphertext that cannot be read (treated as absent). */
    state: "plain" | "old_key" | "unreadable"
    /** Key id of the ciphertext (old_key and unreadable) */
    key_id?: string
    /** Why it cannot be read (unreadable; such as key_mismatch, key_missing, decrypt_failed) */
    reason?: string
}

/**
 * GET /system/config_secrets: the state of config secrets. Admin only; not usable with API keys.
 * In a setup without encryption (off in simple mode), plain-text secrets are not listed. The keyring is read in every setup (no key is created by reading).
 */
export interface GetConfigSecretsResult {
    /** Whether secrets are written encrypted (strict mode, or simple mode with encrypt_secrets: true in db.yaml) */
    encryption: boolean
    /**
     * State of the keyring (never includes key values or the key file location). current_key_id is null if there is no key yet (it is created at the first encryption).
     * null when the keyring cannot be read (for example a malformed KZ_CONFIG_KEY).
     */
    keyring: { source: "env" | "file", current_key_id: string | null, key_ids: string[], /** The key file is in the container's writable layer (no volume; it disappears when the container is recreated) */ on_container_layer: boolean } | null
    locations: ConfigSecretLocation[]
}

/**
 * POST /system/config_secrets/encrypt: the result of "encrypt" (per file) and the state afterwards.
 * removed_backup: a .bak that held plain text was deleted. rewritten_backup: a .bak that held ciphertext of an old key was rewritten with the current key.
 * removed_key_ids and kept_key_ids: for a key file, the old keys deleted because they are no longer used, and the old keys kept because they are still used (absent when keys come from an environment variable).
 */
export interface PostConfigSecretsEncryptResult extends GetConfigSecretsResult {
    files: { file: string, status: "rewritten" | "unchanged" | "not_writable", removed_backup?: boolean, rewritten_backup?: boolean }[]
    removed_key_ids?: string[]
    kept_key_ids?: string[]
}

/**
 * POST /system/config_secrets/rekey: the result of "replace the key" (for a key file). old_key_id is the current key before the replacement, new_key_id is the new current key.
 * An old key stays in kept_key_ids if a file that could not be written or an unreadable ciphertext still uses it (redo with "encrypt").
 */
export interface PostConfigSecretsRekeyResult extends PostConfigSecretsEncryptResult {
    old_key_id: string
    new_key_id: string
    removed_key_ids: string[]
    kept_key_ids: string[]
    /** The key was replaced, but rewriting or cleaning up old keys stopped partway (the reason is in the API log under [CONFIG]; continue with "encrypt") */
    stopped?: true
}

/**
 * POST /system/config_secrets/enable: the result of "turn on encryption" in simple mode.
 * switch: written = encrypt_secrets: true was written to db.yaml; already = encryption was already on (only rewriting was done).
 * tile_server: the result of telling tile-server too. Unless it is written or already, only the API has encryption on.
 */
export interface PostConfigSecretsEnableResult extends PostConfigSecretsEncryptResult {
    switch: "written" | "already"
    tile_server: TileServerSecretEncryptionResult
}

/**
 * Result of "turn on encryption" on tile-server. unavailable: the API does not know tile-server (no TILE_SERVER_INTERNAL_URL or TILE_SERVER_API_KEY).
 * failed: unreachable, or tile-server failed (reason is tile-server's reason or something like tile_server_connect_error; secret values are never included).
 */
export type TileServerSecretEncryptionResult =
    | { status: "written" | "already", files: { file: string, status: "rewritten" | "unchanged" | "not_writable", removed_backup?: boolean }[] }
    | { status: "unavailable" }
    | { status: "failed", reason: string }

/** One server administration account (local-admin) (GET /system/local_admin; secrets and hashes are never included) */
export interface LocalAdminAccount {
    uid: string
    /** User name used to sign in (subject in users; currently only admin) */
    username: string
    /** Whether two-factor authentication is set up */
    mfa_enabled: boolean
    /** Remaining recovery codes (0 if two-factor authentication is not set up) */
    recovery_codes_left: number
    /** When the password was last changed (ISO 8601; also set at creation; null for old rows that lack it) */
    last_password_change_at: string | null
}

/**
 * GET /system/local_admin: the "server administration account" section of the system settings. Admin only; not usable with API keys.
 * The screen builds the entry URL from its own origin (/admin/login; API_BASE_URL of the API may differ from the screen's origin because of the upstream proxy).
 */
export interface GetLocalAdminResult {
    accounts: LocalAdminAccount[]
}
