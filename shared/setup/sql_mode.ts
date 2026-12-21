// Reads the operating mode (sql_mode) and strict mode's login connections (roles) that setup writes to db.yaml.
// The API's CheckDBConfig and UpdateDBConfig and tile-server's POST /setup read them the same way (so calling tile-server directly,
// without the API, cannot write malformed roles). Must not depend on Node APIs so the web UI can use it.

/** Keys allowed in one login connection of roles (same as DBRoleConnection in shared/types) */
const ROLE_CONNECTION_KEYS = ["user", "password", "host", "port", "database", "ssl", "max_connection"] as const

/**
 * SECURITY (role switching): names that cannot be a pg_role (a key of roles): names reserved by PG (PUBLIC, NONE, CURRENT_USER, ...;
 * they mean something else in GRANT and SET ROLE) and names starting with pg_. kazamap later runs GRANT and SET ROLE with them,
 * so names that cannot be created or that change meaning are rejected up front.
 */
const RESERVED_ROLE_NAMES = ["public", "none", "current_user", "session_user", "current_role"]

/** Whether the name can be a role name (no surrounding spaces, up to 63 bytes, no control characters). For pg_role, reserved names and pg_ prefixes are rejected too */
const isRoleName = (name: unknown, { pgRole }: { pgRole: boolean }): name is string => {
    if (typeof name !== "string" || !name || name !== name.trim()) { return false }
    if (new TextEncoder().encode(name).length > 63 || /[\u0000-\u001f\u007f]/.test(name)) { return false }
    if (!pgRole) { return true }
    return !/^pg_/i.test(name) && !RESERVED_ROLE_NAMES.includes(name.toLowerCase())
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)

const isPositiveInt = (v: unknown, max: number) => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max

/** Reads one login connection. Returns null if malformed, including unknown keys (so a typo such as pasword is not silently dropped) */
const readRoleConnection = (rc: unknown): Record<string, unknown> | null => {
    if (!isPlainObject(rc)) { return null }
    if (Object.keys(rc).some(k => !(ROLE_CONNECTION_KEYS as readonly string[]).includes(k))) { return null }
    const out: Record<string, unknown> = {}
    if (rc.user !== undefined && rc.user !== null) {
        if (!isRoleName(rc.user, { pgRole: false })) { return null }
        out.user = rc.user
    }
    // A password is optional (e.g. client certificates). Whether it connects is checked by connecting in the verification step
    if (rc.password !== undefined && rc.password !== null && rc.password !== "") {
        if (typeof rc.password !== "string") { return null }
        out.password = rc.password
    }
    for (const key of ["host", "database"] as const) {
        if (rc[key] === undefined || rc[key] === null || rc[key] === "") { continue }
        if (typeof rc[key] !== "string" || !(rc[key] as string).trim()) { return null }
        out[key] = (rc[key] as string).trim()
    }
    if (rc.port !== undefined && rc.port !== null) {
        if (!isPositiveInt(rc.port, 65535)) { return null }
        out.port = rc.port
    }
    if (rc.ssl !== undefined && rc.ssl !== null) {
        if (typeof rc.ssl !== "boolean" && !isPlainObject(rc.ssl)) { return null }
        out.ssl = rc.ssl
    }
    if (rc.max_connection !== undefined && rc.max_connection !== null) {
        if (!isPositiveInt(rc.max_connection, 1000)) { return null }
        out.max_connection = rc.max_connection
    }
    return out
}

/** Errors of ReadSqlModeInput */
export type SqlModeInputError =
    /** sql_mode is neither simple nor strict, or roles is malformed (name, unknown key, type) */
    | "invalid_parameter"
    /** Strict mode without roles or with empty roles (without login connections nobody can read the user's tables) */
    | "db_strict_roles_required"
    /** roles written in simple mode (simple mode does not read roles; reported instead of silently dropped) */
    | "db_roles_need_strict"

/** sql_mode and roles to write to db.yaml (simple mode writes nothing, i.e. the default simple) */
export type SqlModeYaml = { sql_mode?: "strict", roles?: Record<string, Record<string, unknown>> }

/**
 * Reads the sql_mode and roles to write to db.yaml from setup's db input. Returns an error code if malformed.
 * Simple mode (no sql_mode, or simple) gives {}. Strict mode gives { sql_mode: "strict", roles } (roles with allowed keys only,
 * names without surrounding spaces).
 */
export const ReadSqlModeInput = (db: { sql_mode?: unknown, roles?: unknown } | null | undefined): SqlModeYaml | SqlModeInputError => {
    const mode = db?.sql_mode
    if (mode !== undefined && mode !== null && mode !== "simple" && mode !== "strict") { return "invalid_parameter" }
    const rawRoles = db?.roles
    const hasRoles = rawRoles !== undefined && rawRoles !== null
    if (mode !== "strict") { return hasRoles ? "db_roles_need_strict" : {} }
    if (!hasRoles) { return "db_strict_roles_required" }
    if (!isPlainObject(rawRoles)) { return "invalid_parameter" }
    const entries = Object.entries(rawRoles)
    if (entries.length === 0) { return "db_strict_roles_required" }
    const roles: Record<string, Record<string, unknown>> = {}
    for (const [pgRole, rc] of entries) {
        if (!isRoleName(pgRole, { pgRole: true })) { return "invalid_parameter" }
        const read = readRoleConnection(rc)
        if (!read) { return "invalid_parameter" }
        Object.defineProperty(roles, pgRole, { value: read, enumerable: true, writable: true, configurable: true })
    }
    return { sql_mode: "strict", roles }
}

/** Operating mode of the db input (does not check the shape; for comparisons) */
export const SqlModeOf = (db: { sql_mode?: unknown } | null | undefined): "simple" | "strict" => db?.sql_mode === "strict" ? "strict" : "simple"
