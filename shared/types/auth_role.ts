/**
 * The active role (like USE ROLE in Snowflake). A user has a set of roles they may use (pg_roles of users) and a default role (pg_role),
 * and the sign-in session holds the role in use now. The default role is used when none is chosen.
 * In strict mode (sql_mode: strict in db.yaml), without a role, the user's tables, maps, queries and imports return 403 role_required
 * (admins too; kazamap's own system operations work without a role). In simple mode, without a role the privileges of kazamap's connection role apply.
 * Even in simple mode, an ordinary user who has roles to use but has not chosen one (two or more roles and no default) gets 403 role_required.
 */

/** Response of GET /auth/roles and PUT /auth/role */
export interface AuthRoles {
    /** Whether strict mode is on (without a role, requests are stopped; the web UI always shows the active role) */
    strict: boolean
    /** Roles the user may use */
    roles: string[]
    /** Default role (null if none) */
    default: string | null
    /** Active role (null if none; in strict mode this leads to role_required) */
    active: string | null
    /**
     * There is no active role, so the user's tables, maps, SQL and imports return 403 role_required (strict mode without a role, or simple mode
     * where an ordinary user has roles to use but has not chosen one). The web UI shows "choose a role" for this.
     */
    required?: true
    /**
     * In strict mode, the login connection of the active role is not in roles of db.yaml (tables, maps, SQL and imports return 403 role_not_configured).
     * The web UI shows a banner at the top for this (otherwise the list would just be empty). Not returned for API keys.
     */
    not_configured?: true
    /**
     * In strict mode, the roles the user may use whose login connection is not in roles of db.yaml (including the active role; omitted if none).
     * The web UI marks those rows in the role menu, and shows "switch to another role..." in the top banner only when another role has a connection. Not returned for API keys.
     */
    not_configured_roles?: string[]
    /** When read with an API key (the role is fixed to use_role of the key, and roles is only that role) */
    api_key?: true
    /**
     * Whether the API key's role is fixed (the key has use_role). A key without it (simple mode, or keys from before roles) runs as the owner's default role,
     * so it changes when an admin changes the default (MCP remembers the role only when it is fixed).
     */
    fixed?: true
    /**
     * When read with an API key in strict mode, the key is not allowed to write (sql_write of user_api_keys is not set). Write endpoints (PUT, POST, DELETE
     * and PATCH that do more than read) return 403 api_key_write_not_allowed. MCP removes the two_step tools from its list.
     */
    read_only?: true
}

/** Body of PUT /auth/role. role is a role in the set, or null (back to the default). */
export interface SetAuthRoleRequest {
    role: string | null
}
