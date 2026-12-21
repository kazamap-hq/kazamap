import { createHash, timingSafeEqual } from "node:crypto"
import _ from "ansuko"
import clc from "cli-color"
import { AnyObject, DBOptions } from "kazamap-shared/types"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { CurrentTenant, DEFAULT_TENANT, RegisterTenant, ReplaceTenant, RequireTenantContext, UnregisterTenant } from "kazamap-shared/helpers/db"
import { ExpandEnv, MissingEnvOf } from "kazamap-shared/helpers/env"
import { IsPublicSchema, IsReservedSchemaName } from "kazamap-shared/helpers/owner_role"
import { TileSystemSchemaTooLong } from "kazamap-shared/helpers/schema_acl"
import { IsExampleKeyHash } from "kazamap-shared/helpers/tile_server_key"
import { IsServeMode } from "./mode"

/**
 * The multi-database registry `CONFIG_DIR/servers.yaml`. Top-level keys are tenant IDs (they appear in URLs as `/v1/:tenant/`).
 * It is read once at startup and on the admin CLI's `reload` (PlanServersReload, ApplyServersReload) only; it is not watched.
 * At startup a broken tenant does not stop the others (it answers 503 invalid_config and is logged at startup).
 * On reload, a single error means nothing changes.
 */

/** Shape of a tenant ID (a public value in URLs). Anything else gets 404 before touching the DB or Redis */
export const TENANT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

/** Authentication method of the management endpoints (shared by tenant auth and env TILE_SERVER_AUTH; checked as a set so more can be added) */
export type TenantAuth = "key" | "none"
export const AUTH_MODES: string[] = ["key", "none"]
/** SHA-256 of the empty string */
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex")
const ROLE_MODES: string[] = ["switch", "ignore"]
/** Keys allowed on a tenant, so a typo that would fall back to a default (`auht: none` staying key, `role_mod: ignore` staying switch) is not silently accepted */
const TENANT_KEYS: string[] = ["db", "auth", "role_mode", "api_key_sha256", "render_select"]
/** One render_select entry (`<schema>.<name>`; names cannot contain quotes or dots) */
const RENDER_SELECT_RE = /^[^."\s]+\.[^."\s]+$/
/** Keys not allowed in db (su is given on the spot to the CLI or setup; role_mode goes at the tenant level) */
const DB_FORBIDDEN_KEYS: string[] = ["su_user", "su_password", "role_mode"]
const DB_REQUIRED_KEYS: string[] = ["host", "user", "database", "system_schema"]

export interface Tenant {
    name: string
    auth: TenantAuth
    roleMode: "switch" | "ignore"
    /** api_key_sha256 (32 bytes). Without it only the admin key (TILE_SERVER_API_KEY) is accepted */
    apiKeySha256: Buffer | null
    hasRender: boolean
    /**
     * Relations to GRANT SELECT on to the render user (render_select in servers.yaml, `<schema>.<name>`). Only `tenant setup` and
     * `tenant grant`, run with the admin user, use it. Startup and reload do not: privileges in the user's DB change only when the
     * admin user runs those commands.
     */
    renderSelect: string[]
    /** Connection shown in logs (no password) */
    target: string
    /** Configuration error (if set: 503 invalid_config, and no tenant context is registered) */
    error?: string
}

let registry: Map<string, Tenant> | undefined
/** DB settings of registered tenant contexts (compared on reload to see what changed) */
const registeredDb = new Map<string, DBOptions>()

/** Expands `${KZ_ENV_...}` in string values (nested values too) */
export const ExpandDeep = (v: unknown): unknown => {
    if (typeof v === "string") { return ExpandEnv(v) }
    if (_.isArray(v)) { return v.map(ExpandDeep) }
    if (_.isPlainObject(v)) { return _.mapValues(v as AnyObject, ExpandDeep) }
    return v
}

/** All strings inside a value (for checking `${...}`) */
const stringsOf = (v: unknown): string[] =>
    typeof v === "string" ? [v] : _.isArray(v) || _.isPlainObject(v) ? Object.values(v as AnyObject).flatMap(stringsOf) : []

const clusterHost = (host: unknown): string => _.trim(String(host ?? "")).toLowerCase()

/** Key identifying a cluster (host, port). Roles are per cluster */
const clusterKey = (db: AnyObject): string => `${clusterHost(db.host)}:${_.toNumber(db.port) || 5432}`

/** Login users of a connection (main and render user). The same user as another tenant means a shared role */
const loginUsersOf = (db: AnyObject): string[] =>
    _.compact([_.trim(String(db.user ?? "")), _.trim(String((db.render as AnyObject | undefined)?.user ?? ""))])

/** Key identifying the tables used (host, port, database, system_schema) */
const targetKey = (db: AnyObject): string =>
    `${_.trim(String(db.host ?? "")).toLowerCase()}:${_.toNumber(db.port) || 5432}/${db.database ?? ""}/${db.system_schema ?? ""}`

/** Validates one tenant and builds the DB settings to register. Errors are returned as strings */
const parseTenant = (name: string, raw: unknown): { tenant: Omit<Tenant, "error">, db: DBOptions } | string => {
    if (name === DEFAULT_TENANT) { return `"${DEFAULT_TENANT}" is reserved for db.yaml` }
    if (!TENANT_NAME_RE.test(name)) { return `the name must match ${TENANT_NAME_RE}` }
    if (!_.isPlainObject(raw)) { return "must be a mapping" }
    const v = raw as AnyObject
    const unknownKeys = Object.keys(v).filter(k => !TENANT_KEYS.includes(k))
    if (!_.isEmpty(unknownKeys)) { return `unknown keys: ${unknownKeys.join(", ")} (allowed: ${TENANT_KEYS.join(", ")})` }

    const auth = _.isNil(v.auth) ? "key" : String(v.auth)
    if (!AUTH_MODES.includes(auth)) { return `auth must be "key" or "none"` }
    const roleMode = _.isNil(v.role_mode) ? "switch" : String(v.role_mode)
    if (!ROLE_MODES.includes(roleMode)) { return `role_mode must be "switch" or "ignore"` }
    const hash = _.isNil(v.api_key_sha256) ? null : _.trim(String(v.api_key_sha256)).toLowerCase()
    // SECURITY (authentication): no plaintext keys in the file; only the SHA-256 hex digest (64 characters) is accepted
    if (hash !== null && !/^[0-9a-f]{64}$/.test(hash)) { return "api_key_sha256 must be the SHA-256 hex digest (64 characters) of the key" }
    // The digest of an empty key is rejected. `echo key | sha256sum` includes the trailing newline and matches no key (use `printf %s key | sha256sum`)
    if (hash === EMPTY_SHA256) { return "api_key_sha256 is the digest of an empty key; use the digest of the key itself (printf %s <key> | sha256sum, not echo, which adds a newline)" }

    const renderSelect = _.isNil(v.render_select) ? [] : v.render_select
    if (!_.isArray(renderSelect) || renderSelect.some(r => typeof r !== "string" || !RENDER_SELECT_RE.test(r))) {
        return "render_select must be a list of <schema>.<name> (no quotes, dots or spaces in the names)"
    }

    if (!_.isPlainObject(v.db)) { return "db is required (same form as db.yaml)" }
    const forbidden = Object.keys(v.db).filter(k => DB_FORBIDDEN_KEYS.includes(k))
    if (!_.isEmpty(forbidden)) { return `db must not have ${forbidden.join(", ")} (su is given on the CLI; role_mode goes at the tenant level)` }
    const missingEnv = MissingEnvOf(stringsOf(v.db))
    if (!_.isEmpty(missingEnv)) { return `environment variables are not set or not allowed (only KZ_ENV_*): ${missingEnv.join(", ")}` }
    const db = ExpandDeep(v.db) as AnyObject
    const missing = DB_REQUIRED_KEYS.filter(k => !_.trim(String(db[k] ?? "")))
    if (!_.isEmpty(missing)) { return `db is missing ${missing.join(", ")}` }
    const schema = String(db.system_schema)
    // SECURITY (identifiers): the same checks as POST /setup and startup from DATABASE_URL
    if (IsPublicSchema(schema) || IsReservedSchemaName(schema)) { return "db.system_schema must not be public, $user, information_schema or a pg_ name, and must not contain quotes, $, %, backslash, backquote or control characters" }
    const tooLong = TileSystemSchemaTooLong(schema)
    if (tooLong) { return `db.${tooLong}` }
    if (!_.isNil(db.render) && !_.trim(String((db.render as AnyObject)?.user ?? ""))) { return "db.render.user is required when render is set" }
    if (!_.isEmpty(renderSelect) && _.isNil(db.render)) { return "render_select needs db.render (the render user to grant SELECT to)" }
    // The same rule as RoleModeError (503) at run time, so config check and reload catch it instead of a 503 later
    if (roleMode === "ignore" && db.sql_mode === "strict") { return "role_mode: ignore cannot be combined with db.sql_mode: strict" }
    // SECURITY (authentication): the same rule as KeylessStrictError (503) at run time. Strict mode with auth: none lets any caller
    // choose a pg_role, which breaks the boundary. Blocked by default (this tenant answers 503 invalid_config); passes only with
    // allow_keyless_strict: true in db (at the operator's own risk). Serve-only tasks have no management endpoints and are not checked.
    if (auth === "none" && db.sql_mode === "strict" && db.allow_keyless_strict !== true && !IsServeMode()) {
        return "auth: none cannot be combined with db.sql_mode: strict (anyone could choose a layer's DB role); set a key or db.allow_keyless_strict: true to accept it"
    }
    // SECURITY (authentication): in strict mode with key auth, an api_key_sha256 that is the digest of the example value (change-me-...)
    // makes a guessable key the admin, which breaks the boundary. Blocked by default (503 invalid_config); passes only with
    // allow_weak_key: true in db (at the operator's own risk). A hash cannot show a short key, so only the copied example is caught.
    // Serve-only tasks have no management endpoints and are not checked.
    if (auth === "key" && hash !== null && IsExampleKeyHash(hash) && db.sql_mode === "strict" && db.allow_weak_key !== true && !IsServeMode()) {
        return "api_key_sha256 is the digest of the example key (change-me-to-a-random-secret); anyone can guess it, and in strict mode the key is the admin boundary, "
            + "so they can choose a layer's DB role and read owner-role values through anonymous /tiles. Use a long random key, or set db.allow_weak_key: true to accept it"
    }
    // SECURITY (tenant isolation): render and roles must use the same cluster and DB as db; otherwise they could point at another
    // tenant's DB without being covered by the same-target check
    for (const [label, conn] of [["db.render", db.render], ...Object.entries((db.roles ?? {}) as AnyObject).map(([k, v]) => [`db.roles.${k}`, v])] as [string, unknown][]) {
        if (!_.isPlainObject(conn)) { continue }
        const c = conn as AnyObject
        if ((!_.isNil(c.host) && clusterHost(c.host) !== clusterHost(db.host))
            || (!_.isNil(c.port) && (_.toNumber(c.port) || 5432) !== (_.toNumber(db.port) || 5432))
            || (!_.isNil(c.database) && String(c.database) !== String(db.database))) {
            return `${label} must use the same host, port and database as db (omit them)`
        }
    }

    return {
        tenant: {
            name,
            auth: auth as TenantAuth,
            roleMode: roleMode as Tenant["roleMode"],
            apiKeySha256: hash ? Buffer.from(hash, "hex") : null,
            hasRender: !_.isNil(db.render),
            renderSelect: renderSelect as string[],
            target: `${db.host}:${_.toNumber(db.port) || 5432}/${db.database} (schema ${schema})`,
        },
        db: { system_prefix: "", ...db, role_mode: roleMode } as DBOptions,
    }
}

/** Result of validating one tenant in servers.yaml. db is set only without errors. warnings are reported without blocking ([SECURITY]) */
interface PlannedTenant { tenant: Tenant, db?: DBOptions, warnings?: string[] }

/**
 * SECURITY (tenant isolation): whether the connection user or render user is the same as another tenant's (db.yaml included) on the
 * same cluster (host, port). Roles are per cluster, so when shared, keyless SQL on an auth: none tenant can run
 * `ALTER ROLE CURRENT_USER PASSWORD ...` on the shared role and lock the other tenants out. Reported without blocking, so setups
 * that already run with one user still start.
 */
const sharedLoginWarnings = (name: string, db: AnyObject, parsed: Map<string, ReturnType<typeof parseTenant>>, defaultDb: AnyObject | null): string[] => {
    const mine = loginUsersOf(db)
    const others: [string, AnyObject][] = [
        ...(defaultDb ? [[DEFAULT_TENANT, defaultDb] as [string, AnyObject]] : []),
        ...[...parsed].filter(([n, p]) => n !== name && typeof p !== "string").map(([n, p]) => [n, (p as Exclude<typeof p, string>).db as unknown as AnyObject] as [string, AnyObject]),
    ]
    const sharing = others.filter(([, d]) => clusterKey(d) === clusterKey(db) && loginUsersOf(d).some(u => mine.includes(u))).map(([n]) => n)
    return _.isEmpty(sharing) ? [] : [`shares a DB login user (db.user or db.render.user) with ${sharing.map(n => `"${n}"`).join(", ")} on the same cluster; `
        + "SQL on one tenant (auth: none without a key) can change that role's password and lock the others out. Use separate users per tenant."]
}

/**
 * Validates servers.yaml into per-tenant results (tenant contexts are not touched). Returns a string if the top level is malformed.
 * Errors for default or malformed names cannot be reached from /v1/ (404), so they go to unreachable instead of the results.
 */
const planServers = (raw: unknown): { tenants: Map<string, PlannedTenant>, unreachable: Map<string, string> } | string => {
    const tenants = new Map<string, PlannedTenant>()
    const unreachable = new Map<string, string>()
    if (!raw) { return { tenants, unreachable } }
    if (!_.isPlainObject(raw)) { return "servers.yaml must be a mapping of tenant names" }

    const parsed = new Map<string, ReturnType<typeof parseTenant>>()
    for (const [name, value] of Object.entries(raw as AnyObject)) { parsed.set(name, parseTenant(name, value)) }

    // SECURITY (tenant isolation): when two or more point at the same (host, port, database, system_schema), none of them is used
    // (neither wins), because they would share the same kazamap_tile tables. The same applies to a tenant pointing where db.yaml (default) does.
    const defaultDb = ConfigGet<AnyObject>("db") || null
    const owners = new Map<string, string[]>()
    if (defaultDb) { owners.set(targetKey(defaultDb), [DEFAULT_TENANT]) }
    for (const [name, p] of parsed) {
        if (typeof p === "string") { continue }
        const key = targetKey(p.db as unknown as AnyObject)
        owners.set(key, [...(owners.get(key) ?? []), name])
    }

    for (const [name, p] of parsed) {
        let problem = typeof p === "string" ? p : undefined
        if (typeof p !== "string") {
            const sharing = owners.get(targetKey(p.db as unknown as AnyObject))!.filter(n => n !== name)
            if (!_.isEmpty(sharing)) { problem = `db points to the same database and system_schema as ${sharing.join(", ")}` }
        }
        if (problem || typeof p === "string") {
            const reachable = name !== DEFAULT_TENANT && TENANT_NAME_RE.test(name)
            if (reachable) { tenants.set(name, { tenant: { name, auth: "key", roleMode: "switch", apiKeySha256: null, hasRender: false, renderSelect: [], target: "-", error: problem } }) }
            else { unreachable.set(name, problem!) }
            continue
        }
        tenants.set(name, { tenant: p.tenant, db: p.db, warnings: sharedLoginWarnings(name, p.db as unknown as AnyObject, parsed, defaultDb) })
    }
    return { tenants, unreachable }
}

type LogFns = { log: (...a: unknown[]) => void, warn: (...a: unknown[]) => void, error: (...a: unknown[]) => void }

/** Logs one tenant (at startup, and when added or changed by reload) */
const logTenant = (name: string, p: PlannedTenant, { log, warn, error }: LogFns): void => {
    const t = p.tenant
    if (t.error) {
        error("[SERVERS]", clc.red(`tenant "${name}" is not served (503 invalid_config): ${t.error}`))
        return
    }
    log("[SERVERS]", `tenant "${name}": ${t.target}, auth=${t.auth}, role_mode=${t.roleMode}${t.hasRender ? ", render" : ""}`)
    for (const w of p.warnings ?? []) { warn("[SECURITY]", clc.yellow(`tenant "${name}": ${w}`)) }
    // SECURITY (authentication): auth: none is reported, not blocked. Without a render user, SQL anyone can send can rewrite the tile-server schema.
    // Serve-only tasks have no management endpoints, so they accept no SQL even with auth: none (the management task logs the same line).
    if (t.auth === "none" && !IsServeMode()) {
        warn("[SECURITY]", clc.yellow(`tenant "${name}": auth: none — anyone who can reach tile-server can run SQL on this tenant's DB (/v1/${name}/layers). `
            + "Keep it on an internal network or restrict it in front."
            + (t.hasRender ? "" : " No render user: the SQL runs as the owner of the tile-server schema and can rewrite other layers. Set db.render.")))
        // Strict mode with auth: none passed through allow_keyless_strict: true (otherwise parseTenant gives 503). Repeat that the pg_role boundary does not hold
        if (p.db?.sql_mode === "strict" && p.db?.allow_keyless_strict === true) {
            warn("[SECURITY]", clc.yellow(`tenant "${name}": allow_keyless_strict: true — strict mode with auth: none. Any caller can choose a layer's DB role, so the pg_role boundary does not hold.`))
        }
    } else if (t.roleMode === "ignore" && !t.hasRender) {
        warn("[SECURITY]", clc.yellow(`tenant "${name}": role_mode: ignore without db.render — user SQL runs as the owner of the tile-server schema. Set db.render.`))
    }
    // Strict mode with key auth whose api_key_sha256 is the example digest, passed through allow_weak_key: true (otherwise parseTenant gives 503).
    // Repeat that a guessable key is the admin
    if (t.auth === "key" && t.apiKeySha256 && p.db?.sql_mode === "strict" && p.db?.allow_weak_key === true
        && IsExampleKeyHash(t.apiKeySha256.toString("hex")) && !IsServeMode()) {
        warn("[SECURITY]", clc.yellow(`tenant "${name}": allow_weak_key: true — api_key_sha256 is the digest of the example key (change-me-to-a-random-secret). `
            + "Anyone can guess it; in strict mode the key is the admin boundary and they can choose a layer's DB role."))
    }
}

/**
 * SECURITY (tenant isolation): reads servers.yaml and registers contexts for valid tenants (RegisterTenant). If any tenant is listed,
 * touching the DB outside a tenant context throws (RequireTenantContext; v0 endpoints and startup work are wrapped in the default
 * context). Called once at startup; later calls return what was read.
 * quiet: no logs (migrate.js at each start; app logs the same at startup, so they are not repeated).
 * raw: contents to read instead of CONFIG_DIR/servers.yaml (`kazamap-tile config check --file`).
 */
export const LoadServers = ({ quiet = false, raw: given }: { quiet?: boolean, raw?: unknown } = {}): Map<string, Tenant> => {
    if (registry) { return registry }
    registry = new Map()
    const fns: LogFns = quiet ? { log: () => {}, warn: () => {}, error: () => {} } : { log: console.log, warn: console.warn, error: console.error }
    const plan = planServers(given === undefined ? ConfigGet("servers") : given)
    if (typeof plan === "string") {
        fns.error("[SERVERS]", clc.red(`${plan}; ignored`))
        return registry
    }
    for (const [name, problem] of plan.unreachable) { fns.error("[SERVERS]", clc.red(`tenant "${name}" is not served: ${problem}`)) }
    for (const [name, p] of plan.tenants) {
        if (p.db) {
            RegisterTenant(name, p.db)
            registeredDb.set(name, p.db)
        }
        registry.set(name, p.tenant)
        logTenant(name, p, fns)
    }
    if (registry.size > 0) {
        RequireTenantContext()
    }
    return registry
}

/** A reload plan (PlanServersReload). Names are tenants in servers.yaml */
export interface ServersReloadPlan {
    /** To add (not there before, or had a configuration error before) */
    added: string[]
    /** To remove */
    removed: string[]
    /** Target changed (host, port, database, system_schema). Jobs and caches of the old DB are dropped and the version check starts over */
    retargeted: string[]
    /** Same target, other db values changed (user, password, render, pool, role_mode). Running work continues; new pools are used from now on */
    reconnected: string[]
    /** Only auth or api_key changed (the DB context is not touched) */
    retagged: string[]
    /** Tenants without errors in the new servers.yaml (their connections are checked) */
    served: string[]
    /** Errors (if any, nothing changes) */
    errors: string[]
    /** Details (used by ApplyServersReload) */
    planned: Map<string, PlannedTenant>
}

const sameBuffer = (a: Buffer | null, b: Buffer | null): boolean => a === null || b === null ? a === b : a.equals(b)

/**
 * Validates new servers.yaml contents (raw) and computes the difference from the current registry (for reload; changes nothing).
 * Any error goes to errors, and then reload changes nothing: unlike startup, it never goes ahead with only the broken tenants at 503.
 */
export const PlanServersReload = (raw: unknown): ServersReloadPlan => {
    const current = LoadServers({ quiet: true })
    const plan: ServersReloadPlan = { added: [], removed: [], retargeted: [], reconnected: [], retagged: [], served: [], errors: [], planned: new Map() }
    const parsed = planServers(raw)
    if (typeof parsed === "string") {
        plan.errors.push(parsed)
        return plan
    }
    for (const [name, problem] of parsed.unreachable) { plan.errors.push(`tenant "${name}": ${problem}`) }
    plan.planned = parsed.tenants
    for (const [name, p] of parsed.tenants) {
        if (p.tenant.error) {
            plan.errors.push(`tenant "${name}": ${p.tenant.error}`)
            continue
        }
        plan.served.push(name)
        const before = current.get(name)
        const beforeDb = registeredDb.get(name)
        if (!before || before.error || !beforeDb) {
            plan.added.push(name)
        } else if (targetKey(beforeDb as unknown as AnyObject) !== targetKey(p.db as unknown as AnyObject)) {
            plan.retargeted.push(name)
        } else if (!_.isEqual(beforeDb, p.db)) {
            plan.reconnected.push(name)
        } else if (before.auth !== p.tenant.auth || !sameBuffer(before.apiKeySha256, p.tenant.apiKeySha256)) {
            plan.retagged.push(name)
        }
    }
    for (const name of current.keys()) {
        if (!parsed.tenants.has(name)) { plan.removed.push(name) }
    }
    return plan
}

/** Whether the plan changes anything */
export const HasServersChanges = (plan: ServersReloadPlan): boolean =>
    [plan.added, plan.removed, plan.retargeted, plan.reconnected, plan.retagged].some(l => !_.isEmpty(l))

/**
 * SECURITY (tenant isolation): applies an error-free plan to the registry and the tenant contexts (reload). Removed tenants are
 * unregistered (UnregisterTenant), added ones registered, and changed ones replaced (ReplaceTenant, which raises the generation
 * when the target changed). Caches, jobs and startup work are the caller's job (control.ts).
 * When changing: never apply a plan with errors.
 */
export const ApplyServersReload = async (plan: ServersReloadPlan): Promise<void> => {
    if (!_.isEmpty(plan.errors)) { throw new Error(_.jsonStringify({ position: "SERVERS", reason: "invalid_config", message: plan.errors.join("; ") })) }
    const current = LoadServers({ quiet: true })
    const fns: LogFns = { log: console.log, warn: console.warn, error: console.error }
    for (const name of plan.removed) {
        if (registeredDb.has(name)) { UnregisterTenant(name) }
        registeredDb.delete(name)
        current.delete(name)
        console.log("[SERVERS]", `tenant "${name}": removed`)
    }
    for (const name of plan.added) {
        const p = plan.planned.get(name)!
        RegisterTenant(name, p.db!)
        registeredDb.set(name, p.db!)
        current.set(name, p.tenant)
        logTenant(name, p, fns)
    }
    for (const name of [...plan.retargeted, ...plan.reconnected]) {
        const p = plan.planned.get(name)!
        await ReplaceTenant(name, p.db!, { sameTarget: plan.reconnected.includes(name) })
        registeredDb.set(name, p.db!)
        current.set(name, p.tenant)
        logTenant(name, p, fns)
    }
    for (const name of plan.retagged) {
        const p = plan.planned.get(name)!
        current.set(name, p.tenant)
        logTenant(name, p, fns)
    }
    if (current.size > 0) {
        RequireTenantContext()
    }
}

/**
 * SECURITY (tenant isolation): a tag for a tenant's target (host, port, database, system_schema): the first 16 hex digits of SHA-256,
 * so names are not exposed. It is attached to queued jobs so that, after reload changes the target, jobs queued for the old target
 * never run on the new DB (runJob in app.ts). null for default and for tenants without a context.
 */
export const TenantTargetTag = (name: string): string | null => {
    const db = registeredDb.get(name)
    if (!db) { return null }
    // Called for every cache key (TenantCacheMark in tenant_scope.ts), so it is computed only once per settings object
    let tag = targetTags.get(db)
    if (!tag) {
        tag = createHash("sha256").update(targetKey(db as unknown as AnyObject)).digest("hex").slice(0, 16)
        targetTags.set(db, tag)
    }
    return tag
}
const targetTags = new WeakMap<DBOptions, string>()

/**
 * SECURITY (tenant isolation): names of registered servers.yaml tenants pointing at the same (host, port, database, system_schema)
 * as db (db.yaml shape). `POST /setup` and `PUT /setup` use it so default is never connected to a tenant's target (that would share
 * the tables and let v0 endpoints read and write that tenant's layers). Compared the same way as planServers at startup and reload
 * (a host name and an IP for the same host are not recognized as the same).
 */
export const TenantsSharingTarget = (db: AnyObject): string[] => {
    const key = targetKey(db)
    return [...registeredDb].filter(([, d]) => targetKey(d as unknown as AnyObject) === key).map(([name]) => name)
}

/** Login roles and passwords in db (connection user, render user, roles; password is undefined when not set) */
const loginsOf = (db: AnyObject): { role: string, password?: string }[] => {
    const pw = (v: unknown) => typeof v === "string" && v !== "" ? v : undefined
    const conns = [db, db.render, ...Object.values((db.roles ?? {}) as AnyObject)].filter(_.isPlainObject) as AnyObject[]
    return conns.filter(c => _.trim(String(c.user ?? ""))).map(c => ({ role: String(c.user), password: pw(c.password) }))
}

/**
 * SECURITY (privileges): roles that tenant name uses as connection or render user and that another tenant on the same cluster
 * (host, port) lists with a different password. `tenant setup` resets the password of existing roles to the one in servers.yaml,
 * so running it would lock the other tenant out. setup stops when this finds any; config check reports them.
 * Roles belong to the cluster, so database is not compared. A host name and an IP are not recognized as the same (as in targetKey).
 * Not compared when either side has no password.
 */
export const LoginPasswordConflicts = (name: string): { role: string, tenants: string[] }[] => {
    const mine = registeredDb.get(name) as unknown as AnyObject | undefined
    if (!mine) { return [] }
    const cluster = clusterKey(mine)
    // render and roles are limited to db's cluster, so the cluster is taken from db's host and port
    const others = [...registeredDb].filter(([n, d]) => n !== name && clusterKey(d as unknown as AnyObject) === cluster)
        .flatMap(([n, d]) => loginsOf(d as unknown as AnyObject).map(l => ({ ...l, tenant: n })))
    // setup resets only the connection and render users (not roles)
    const mineLogins = loginsOf(_.pick(mine, ["user", "password", "render"]))
    return _.uniqBy(mineLogins, "role").flatMap(({ role, password }) => {
        if (password === undefined) { return [] }
        const tenants = _.uniq(others.filter(o => o.role === role && o.password !== undefined && o.password !== password).map(o => o.tenant))
        return _.isEmpty(tenants) ? [] : [{ role, tenants }]
    })
}

/** Whether servers.yaml lists any tenant (a multi-database process) */
export const IsMultiTenant = (): boolean => LoadServers().size > 0

/** Names of servers.yaml tenants without configuration errors (registered; default not included) */
export const ServedTenants = (): string[] => [...LoadServers().values()].filter(t => !t.error).map(t => t.name)

/** A servers.yaml tenant (not default). undefined if not listed */
export const TenantOf = (name: string): Tenant | undefined => LoadServers().get(name)

/**
 * SECURITY (authentication): whether the Bearer key is the tenant's key (api_key_sha256 in servers.yaml). Both are hashed with SHA-256
 * and compared in constant time, so the comparison never ends early on length.
 */
export const MatchesTenantKey = (tenant: Tenant, bearer: string): boolean => MatchesTenantKeyDigest(tenant, KeyDigest(bearer))

/** MatchesTenantKey with the Bearer's SHA-256 (KeyDigest) computed in advance, so it is computed once when comparing many tenants (status details) */
export const MatchesTenantKeyDigest = (tenant: Tenant, digest: Buffer): boolean =>
    !!tenant.apiKeySha256 && timingSafeEqual(digest, tenant.apiKeySha256)

/** SHA-256 of a key (32 bytes). Both sides are hashed before timingSafeEqual so a length difference cannot end the comparison early (also used by gateway/auth.ts) */
export const KeyDigest = (s: string): Buffer => createHash("sha256").update(s).digest()

/**
 * URL prefix of the current tenant (for a layer's tile_url_template and PMTiles tile_url). "" for default (v0 URLs), `/v1/<tenant>` otherwise.
 */
export const TenantUrlPrefix = (): string => {
    const tenant = CurrentTenant()
    // SECURITY (tenant isolation): throws outside a tenant context (fail closed; never returns the default URL)
    if (!tenant) { throw new Error(_.jsonStringify({ position: "SERVERS", reason: "tenant_context_missing", message: "a tenant URL was built outside a tenant context" })) }
    return tenant === DEFAULT_TENANT ? "" : `/v1/${tenant}`
}
