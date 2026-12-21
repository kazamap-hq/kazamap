
export type AnyObject<T = any> = Record<string, T>
export type Nil = null | undefined

/**
 * Whether a tile-server layer is public or private (map_configs.visibility). A tile-server in strict mode that has a verification key asks for a signed grant
 * on /tiles and /pmtiles of private layers. The default is private (only layers explicitly made public are public).
 * tile-server reads this too, so it lives here and not in layers.ts (which pulls in the style types).
 */
export type LayerVisibility = "public" | "private"
export const LAYER_VISIBILITIES: LayerVisibility[] = ["public", "private"]

export interface DBOptions {
    host: string
    user: string
    password?: string
    port?: number
    database: string
    ssl?: {
        rejectUnauthorized?: boolean
        ca?: string
        key?: string
        cert?: string
    } | boolean
    pool_options?: {
        max_connection?: number
        idle_timeout_sec?: number
        connection_timeout_sec?: number
        query_timeout_sec?: number
    },
    keep_alive?: boolean
    keep_alive_initial_delay_sec?: number
    idle_in_transaction_session_timeout?: number
    statement_timeout_sec?: number
    lock_timeout_sec?: number
    connection_timeout_sec?: number
    options?: string,
    job_timeout_sec?: number
    timezone?: string
    system_role?: string
    system_schema: string
    system_prefix: string
    /**
     * How the user's SQL (query tab and so on) runs. simple when omitted.
     * - simple: BEGIN READ ONLY on kazamap's connection (kazamap_app), then SET LOCAL ROLE pg_role (pg_role is not a security boundary)
     * - strict: runs on the login connection of each pg_role (roles). A user without connection info cannot use SQL features (403).
     * SQL that kazamap builds itself (grid, edits, scans and so on) does SET LOCAL ROLE on kazamap's connection in both modes.
     */
    sql_mode?: "simple" | "strict"
    /** Login connection per pg_role in strict mode. The key is users.pg_role. Write roles that a DBA made with LOGIN (kazamap does not create them). */
    roles?: Record<string, DBRoleConnection>
    /**
     * Render user of tile-server. The user of the connection that runs the user's SQL (tiles, probes, creating cache tables and so on) in simple mode.
     * The administrator creates and writes a role that owns no tile-server schema and has only pg_role membership (SET); kazamap does not create it.
     * When omitted, the main connection is used. Not used in strict mode (the login connections in roles run it). The API does not read this. `user` is required.
     */
    render?: DBRoleConnection
    /**
     * Whether tile-server uses the layer's pg_role when running the user's SQL. switch when omitted. The API does not read this.
     * - switch: SET ROLE to pg_role (in strict mode, use the pg_role login connection)
     * - ignore: ignores pg_role (no SET ROLE). Runs as the render user if there is one, else as the main connection user (same as the old tile server).
     *   Not combined with strict mode (with both, anything that runs the user's SQL returns 503).
     */
    role_mode?: "switch" | "ignore"
    /**
     * SECURITY (tile-server authentication): whether to allow strict mode (sql_mode: strict) together with a setup that accepts admin endpoints without a key
     * (TILE_SERVER_AUTH=none in env, or auth: none on a tenant). false when omitted. Strict mode uses pg_role as the boundary, but without a key the caller
     * can pick any pg_role, which breaks the boundary (an anonymous caller could create a layer for any role, and values only that role can read would end up in tiles).
     * By default layers and tiles (anything that runs the user's SQL) return 503 invalid_config. It passes only when the server administrator accepts this risk and sets true
     * (at their own risk; it cannot be set from env, only in the config file). Serve-only mode has no admin endpoints, so it never checks this. The API does not read this.
     */
    allow_keyless_strict?: boolean
    /**
     * SECURITY (tile-server authentication): whether to allow strict mode (sql_mode: strict) together with a weak shared key (TILE_SERVER_API_KEY shorter than 32 characters,
     * or an example value). false when omitted. The key is the administrator, so a weak or example key lets anyone guess or reuse it, call the admin endpoints, create a layer
     * for any pg_role, and read through anonymous /tiles the values only that role can read (same as with no key). By default layers and tiles (anything that runs the user's SQL)
     * return 503 invalid_config. It passes only when the server administrator accepts this risk and sets true (at their own risk; it cannot be set from env, only in the config file).
     * Only TILE_SERVER_API_KEY in env (the default scheme) is checked: a tenant holds only the hash api_key_sha256 and its length or example value cannot be judged.
     * No key at all (auth: none) is covered by allow_keyless_strict (the key is not a boundary). Serve-only mode has no admin endpoints. The API does not read this.
     */
    allow_weak_key?: boolean
}

/** Login connection in strict mode. Omitted fields (host, port, database, ssl and so on) are the same as the main part of db.yaml. */
export interface DBRoleConnection {
    /** Role name to sign in as. The same as pg_role (the key) when omitted. */
    user?: string
    password?: string
    host?: string
    port?: number
    database?: string
    ssl?: DBOptions["ssl"]
    /** Maximum connections of this role's pool. 2 when omitted. */
    max_connection?: number
}

export interface RedisOptions {
    host: string
    port?: number
    password?: string
    username?: string
    db?: number
    /** true connects with TLS (verified with Node's default CAs; rediss:// in REDIS_URL) */
    tls?: boolean
}

export type AuthProviderType = "oidc" | "firebase" | "password"

/**
 * Roles for users created in users by IdP auto-provisioning (OIDC, firebase). Used only at creation (existing users are not changed).
 * When omitted: role: user and no pg_role. pg_roles and pg_role are read the same way as an invitation (POST /users): if pg_roles is omitted only pg_role is used, and pg_role must be in the set.
 * They are written without checking that the roles are usable (the settings screen and user management warn about that).
 */
export interface NewUserOptions {
    role?: "user" | "admin"
    pg_roles?: string[]
    pg_role?: string
}

export type AuthOptions = (
    | {
        type: "password"
        /** Not used (a temporary password always has to be changed on first sign-in regardless of settings; a value written by an earlier setup is ignored) */
        change_password_required?: boolean
        min_length?: number,
        upper_case_required?: boolean
        number_required?: boolean
        symbol_required?: boolean
        /** Maximum mails per hour to the same address for "forgot password" (3 when omitted) */
        reset_limit_per_hour?: number
    }
    | {
        type: "oidc"
        client_secret: string
        issuer_url?: string
        client_id?: string
        scopes?: string[]
        require_mfa?: string | boolean
        require_acr?: string
        max_age_seconds?: number
        /**
         * IdP URL to send the user to on sign-out. If set, it is used as written (no query added) instead of end_session_endpoint from discovery.
         * For IdPs such as Cognito that do not expose the standard end_session_endpoint (for example `https://<domain>/logout?client_id=...&logout_uri=...`).
         */
        logout_url?: string
        /** Return URL after sign-out, sent to end_session_endpoint. The top of the screen's public URL when omitted. It must be registered at the IdP. */
        post_logout_redirect_uri?: string
        new_user?: NewUserOptions
    }
    | {
        type: "firebase"
        project_id: string
        api_key: string
        /** Sign-in methods (names from FIREBASE_SIGN_IN_PROVIDERS). Only google when omitted; the API drops unknown names. */
        providers?: string[]
        /** Whether to show "create an account" (default false; only effective when providers includes password) */
        allow_signup?: boolean
        new_user?: NewUserOptions
    }
    | { type: "none" }
)
