import clc from "cli-color"
import _ from "ansuko"
import { AllowsKeylessStrict, AllowsWeakKey, First, GetSqlMode, GetSystemSchemaName, IsDbSwitchedError, RenderClient, RenderConnectionUser, RollbackAndRelease, Rows } from "kazamap-shared/helpers/db"
import { IsWeakTileServerApiKey, TileServerApiKey } from "kazamap-shared/helpers/tile_server_key"
import { TileSystemSchemaTooLong, WarnSystemSchemaAcl } from "kazamap-shared/helpers/schema_acl"
import { WarnRenderUser, WarnRoleLogins } from "kazamap-shared/helpers/role_check"
import { CacheSchemaName, FallBackFromRender, IgnoresPgRole, KeylessStrictError, PgErrorCode, ResetRenderFallback, RestoreRenderLogin, RoleModeError, WarnPostgisSchemaAcl, WeakKeyStrictError } from "./layer_sql"
import { AuthMode } from "@src/gateway/auth"
import { IsServeMode } from "./mode"
import { RebuildLayersForRoleLogin, RenameLegacyCacheTables } from "./layer"
import { ConfigLabel, TenantMark } from "./tenant_scope"

// Startup checks of the DB setup (WarnDbSetup) and layer reconciliation (ReconcileLayers).
// They only warn or queue rebuilds; nothing here GRANTs (roles belong to the cluster).
//
/**
 * pg_role values in map_configs that lack USAGE or CREATE on the cache table schema. Rebuilding their cache layers fails with 42501.
 * Both USAGE and CREATE are checked: granting only CREATE leaves the build failing.
 * Nothing is checked when the cache table schema does not exist yet (before upgrading). Only layers that can create cache tables
 * (cache, auto) are counted; direct layers need no CREATE.
 */
const ROLES_WITHOUT_CACHE_CREATE_SQL = `
SELECT r.rolname::text AS role
FROM (SELECT DISTINCT pg_role FROM $T{map_configs} WHERE deleted_at IS NULL AND pg_role IS NOT NULL AND cache_mode IN ('cache', 'auto')) m
JOIN pg_catalog.pg_roles r ON r.rolname OPERATOR(pg_catalog.=) m.pg_role::name
JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) $1::name
WHERE NOT pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE') OR NOT pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE')
ORDER BY 1`

const warnRolesWithoutCacheCreate = async (): Promise<void> => {
    const schema = CacheSchemaName()
    const rows = await Rows<{ role: string }>(ROLES_WITHOUT_CACHE_CREATE_SQL, [schema]) ?? []
    if (_.isEmpty(rows)) { return }
    console.warn("[CONFIG]", clc.yellow(`DB role(s) used by layers have no USAGE or CREATE on the cache table schema "${schema}"; rebuilding their cache layers fails with 42501: ${rows.map(r => r.role).join(", ")}. GRANT USAGE, CREATE ON SCHEMA "${schema}" TO <role>.`))
}

/**
 * pg_role values of layers that user $1 cannot SET ROLE to. For the render user, those layers run on tile-server's own connection
 * (FallBackFromRender; no protection). For tile-server's connection user itself, those layers fail with 42501 (warnConnectionUserLayers).
 * $2 is the pg_has_role privilege ('SET' on PG16 and later, which ignores SET FALSE memberships; 'MEMBER' before that).
 */
const ROLES_RENDER_CANNOT_SET_SQL = `
SELECT r.rolname::text AS role
FROM (SELECT DISTINCT pg_role FROM $T{map_configs} WHERE deleted_at IS NULL AND pg_role IS NOT NULL) m
JOIN pg_catalog.pg_roles r ON r.rolname OPERATOR(pg_catalog.=) m.pg_role::name
JOIN pg_catalog.pg_roles u ON u.rolname OPERATOR(pg_catalog.=) $1::name
WHERE NOT pg_catalog.pg_has_role(u.oid, r.oid, $2::text)
ORDER BY 1`

/**
 * Layers without a pg_role (tile-server used without the API; the API always sets one) run on tile-server's own connection even
 * with a render user (see renderUnusable in layer_sql.ts). If any exist, warn that they are not protected.
 */
const LAYERS_WITHOUT_ROLE_SQL = `SELECT pg_catalog.count(*)::int AS count FROM $T{map_configs} WHERE deleted_at IS NULL AND pg_role IS NULL`

/** The pg_has_role privilege ($2 of ROLES_RENDER_CANNOT_SET_SQL) */
const setRolePrivilege = async (): Promise<string> => {
    const version = Number((await First<{ v: string }>("SELECT pg_catalog.current_setting('server_version_num') AS v"))?.v ?? 0)
    return version >= 160000 ? "SET" : "MEMBER"
}

/**
 * Warns about layer pg_roles that tile-server's connection user cannot SET ROLE to (a missing GRANT from the existing-database guide,
 * for example when tile-server connects as a different user from the API, or a pg_role was added later). Dropping cache tables owned
 * by such a role (DropCacheTables, GC) fails with 42501 in every mode. In simple mode probing, tiles and cache table creation fail too,
 * unless the render user can switch to that role (then they run on the render connection). Never shown for a superuser
 * (pg_has_role is always true). Does not GRANT: roles belong to the cluster.
 */
const warnConnectionUserLayers = async (): Promise<void> => {
    const user = (await First<{ u: string }>("SELECT current_user::text AS u"))?.u
    if (!user) { return }
    const rows = await Rows<{ role: string }>(ROLES_RENDER_CANNOT_SET_SQL, [user, await setRolePrivilege()]) ?? []
    if (_.isEmpty(rows)) { return }
    console.warn("[CONFIG]", clc.yellow(`tile-server's DB user "${user}" cannot SET ROLE to DB role(s) used by layers: ${rows.map(r => r.role).join(", ")}. With these roles, dropping the cache tables of their layers fails with 42501 (permission denied) in every mode, and so do probing and tiles in simple mode unless a usable render user (${ConfigLabel()} render) can SET ROLE to them. GRANT <role> TO "${user}" (PostgreSQL 16 and later: WITH INHERIT FALSE, SET TRUE).`))
}

/** In simple mode with a render user, warns about layers that do not run as the render user (warnings about the render user itself are in shared WarnRenderUser) */
const warnRenderUserLayers = async (user: string): Promise<void> => {
    const privilege = await setRolePrivilege()
    const rows = await Rows<{ role: string }>(ROLES_RENDER_CANNOT_SET_SQL, [user, privilege]) ?? []
    if (!_.isEmpty(rows)) {
        // SECURITY (render user): maps still render (simple mode). Layers of those roles run on tile-server's own connection, and the
        // missing protection is reported. When changing: keep the warning whenever a layer falls back.
        for (const r of rows) { FallBackFromRender(r.role) }
        console.warn("[SECURITY]", clc.yellow(`the render user "${user}" (${ConfigLabel()} render) cannot SET ROLE to DB role(s) used by layers: ${rows.map(r => r.role).join(", ")}. Layers of these roles run on tile-server's own connection as before (the render user does not protect them). GRANT <role> TO "${user}" WITH INHERIT FALSE, SET TRUE (PostgreSQL 15 and earlier: make "${user}" NOINHERIT and GRANT <role> TO "${user}"), then restart tile-server.`))
    }
    const count = (await First<{ count: number }>(LAYERS_WITHOUT_ROLE_SQL))?.count ?? 0
    if (count > 0) {
        console.warn("[SECURITY]", clc.yellow(`${count} layer(s) have no pg_role. They run on tile-server's own connection as before (the render user "${user}" does not protect them). Give those layers a pg_role to run them through the render user.`))
    }
}

/**
 * What role_mode: ignore needs when the render user runs SQL: the render user creates and owns cache tables, so dropping them
 * (rebuilds, GC) is done by tile-server's connection user after SET ROLE to the render user (DropCacheTables).
 * Creating them needs USAGE and CREATE on the cache table schema.
 */
const RENDER_FOR_IGNORE_SQL = `
SELECT pg_catalog.pg_has_role(current_user, r.oid, $2::text) AS can_set,
       pg_catalog.has_schema_privilege(r.oid, n.oid, 'USAGE') AS usage, pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE') AS "create"
FROM pg_catalog.pg_roles r LEFT JOIN pg_catalog.pg_namespace n ON n.nspname OPERATOR(pg_catalog.=) $3::name
WHERE r.rolname OPERATOR(pg_catalog.=) $1::name`

/**
 * SECURITY (role switching): reports a role_mode: ignore setup (layer pg_roles are not used); does not stop anything.
 * Without a render user, user SQL runs as the owner of the tile-server schema (the connection user) and can rewrite other layers' SQL,
 * so it is a [SECURITY] warning. With one, the privileges needed to create and drop cache tables are reported as [CONFIG].
 * Nothing is GRANTed: roles belong to the cluster.
 */
const warnIgnoreRoleMode = async (renderUser: string | null): Promise<void> => {
    const me = (await First<{ u: string }>("SELECT current_user::text AS u"))?.u ?? "?"
    if (!renderUser) {
        console.warn("[SECURITY]", clc.yellow(`${ConfigLabel()} role_mode: ignore without a render user: user SQL of every layer runs as tile-server's DB user "${me}", which owns the tile-server tables. A layer's SQL can read and rewrite other layers. Set a render user (${ConfigLabel()} render) that owns nothing and has SELECT on the data.`))
        return
    }
    const schema = CacheSchemaName()
    const row = await First<{ can_set: boolean, usage: boolean | null, create: boolean | null }>(RENDER_FOR_IGNORE_SQL, [renderUser, await setRolePrivilege(), schema])
    if (!row) { return }
    if (!row.can_set) {
        console.warn("[CONFIG]", clc.yellow(`${ConfigLabel()} role_mode: ignore: tile-server's DB user "${me}" cannot SET ROLE to the render user "${renderUser}". Cache tables made by the render user cannot be dropped (rebuilds and GC fail with 42501). GRANT "${renderUser}" TO "${me}" (PostgreSQL 16 and later: WITH INHERIT FALSE, SET TRUE).`))
    }
    if (row.usage !== true || row.create !== true) {
        console.warn("[CONFIG]", clc.yellow(`${ConfigLabel()} role_mode: ignore: the render user "${renderUser}" has no USAGE and CREATE on the cache table schema "${schema}"; building cache layers fails with 42501. GRANT USAGE, CREATE ON SCHEMA "${schema}" TO "${renderUser}".`))
    }
}

/** Retry interval when the render user login check failed temporarily */
const RENDER_LOGIN_RETRY_MS = 30_000

/**
 * Run number of WarnDbSetup. When the check runs again, retries from earlier runs (retryRenderUserLogin) stop
 * (the same shape as run in the API's tile_connection_check.ts). Numbers are process-wide; the latest run is kept per tenant,
 * so re-checking one tenant does not stop another tenant's retries.
 */
let setupRuns = 0
const latestRuns = new Map<string, number>()
const latestRunKey = (): string => TenantMark() ?? ""
/** Whether the run is the latest one for the current tenant */
const isLatestRun = (run: number): boolean => latestRuns.get(latestRunKey()) === run

/** Whether the tenant's context was removed or does not exist (a tenant removed by reload) */
const isTenantGone = (e: unknown): boolean => /"reason":"(tenant_removed|unknown_tenant)"/.test((e as Error)?.message ?? "")

/** Whether it is an authentication failure (SQLSTATE 28: wrong password, NOLOGIN, pg_hba; never connects until fixed). Same rule as openSeparateSql */
const isAuthFailure = (e: unknown): boolean => (PgErrorCode(e) ?? "").startsWith("28")

/**
 * SECURITY (render user): connects once to see whether the render user can log in (wrong password, NOLOGIN, pg_hba, unreachable).
 * If not, user SQL runs on tile-server's own connection (FallBackFromRender; simple mode puts rendering the map first; no protection).
 * If the failure is not an authentication failure (connection limit, connect timeout, unreachable), it retries after a pause and goes
 * back to the render connection once it connects (retryRenderUserLogin), so a temporary failure does not drop the protection until restart.
 */
const warnRenderUserLogin = async (user: string, run: number): Promise<void> => {
    try {
        await RollbackAndRelease(await RenderClient())
    } catch (e) {
        if (IsDbSwitchedError(e)) { throw e }
        FallBackFromRender(null)
        const fallback = `cannot connect as the render user "${user}" (${ConfigLabel()} render): ${(e as Error)?.message}. User SQL runs on tile-server's own connection as before (the render user does not protect anything).`
        if (isAuthFailure(e)) {
            console.warn("[SECURITY]", clc.yellow(`${fallback} Fix it and restart tile-server.`))
            return
        }
        console.warn("[SECURITY]", clc.yellow(`${fallback} Retrying every ${RENDER_LOGIN_RETRY_MS / 1000} seconds; the render user is used again once it connects. If this continues, check ${ConfigLabel()} render (host, port, password).`))
        retryRenderUserLogin(user, run)
    }
}

/**
 * Retries the render user login after a pause. On success clears the "cannot log in" state (RestoreRenderLogin). Stops on an
 * authentication failure (fix and restart). Stops silently when the check ran again (no longer the tenant's latest run), the
 * connection was switched, or the render user is no longer used.
 * While it is down the render connection is never borrowed, so openSeparateSql cannot hold a "cannot log in" state; clearing it is safe.
 */
const retryRenderUserLogin = (user: string, run: number): void => {
    setTimeout(async () => {
        if (!isLatestRun(run)) { return }
        try {
            // RenderClient throws if the user is gone (the catch below stops)
            if (GetSqlMode() === "strict" || RenderConnectionUser() !== user) { return }
            await RollbackAndRelease(await RenderClient())
        } catch (e) {
            // A removed tenant's (reload) context makes no new connections (tenant_removed). Do not keep retrying silently
            if (!isLatestRun(run) || IsDbSwitchedError(e) || isTenantGone(e)) { return }
            if (isAuthFailure(e)) {
                console.warn("[SECURITY]", clc.yellow(`cannot connect as the render user "${user}" (${ConfigLabel()} render): ${(e as Error)?.message}. User SQL keeps running on tile-server's own connection. Fix it and restart tile-server.`))
                return
            }
            retryRenderUserLogin(user, run)
            return
        }
        if (!isLatestRun(run)) { return }
        RestoreRenderLogin()
        console.info("[SECURITY]", `connected as the render user "${user}" (${ConfigLabel()} render). User SQL of layers with a pg_role runs through the render user again.`)
    }, RENDER_LOGIN_RETRY_MS).unref()
}

/** Interval and time limit of WaitDbLogin */
const DB_LOGIN_POLL_MS = 3_000
const DB_LOGIN_WAIT_MS = 5 * 60_000

/**
 * Waits until the DB accepts the password in db.yaml. For a setup that saved a new admin password of the bundled database which the
 * API applies in its last step: checks run before that fail to log in. Returns on any other result, and after the time limit, so the
 * checks that follow report the problem.
 */
export const WaitDbLogin = async (): Promise<void> => {
    const until = Date.now() + DB_LOGIN_WAIT_MS
    while (Date.now() < until) {
        try {
            await First("SELECT 1")
            return
        } catch (e) {
            if (IsDbSwitchedError(e)) { throw e }
            if (!isAuthFailure(e)) { return }
        }
        await new Promise<void>(resolve => { setTimeout(resolve, DB_LOGIN_POLL_MS).unref() })
    }
}

/**
 * Checks the DB setup and warns (at startup, after POST /setup and after switching the connection; always called without awaiting).
 * Depends only on the DB settings, so it also runs without redis.yaml. Failures are only logged.
 */
export const WarnDbSetup = async (): Promise<void> => {
    // Forget the remembered "render user unusable" states first, so entries for the previous DB's roles do not survive a switch even
    // if the last check failed halfway. The checks below and openSeparateSql at run time learn them again.
    ResetRenderFallback()
    const run = ++setupRuns
    latestRuns.set(latestRunKey(), run)
    // Prefix for the shared check messages (tenants add their name; "db.yaml" in those messages means that tenant in servers.yaml)
    const who = TenantMark() ? `tile-server (${ConfigLabel()})` : "tile-server"
    try {
        // The cache table schema must fit the identifier length limit (as in setup and migrate; migrate fails on it, but a DB migrated before is reported here)
        const tooLong = TileSystemSchemaTooLong(GetSystemSchemaName() ?? "")
        if (tooLong) { console.error("[CONFIG]", clc.red(`${tooLong} ("_cache" is appended for the cache table schema). Move kazamap's tile-server tables to a shorter schema.`)) }
        // Checks CREATE on the PostGIS schema and on system_schema
        await WarnPostgisSchemaAcl()
        // pg_role needs CREATE only on the cache table schema
        await WarnSystemSchemaAcl(who, `pg_role needs CREATE only on "${CacheSchemaName()}" (cache tables live there).`)
        // A bad role_mode (unknown value, or combined with strict mode): anything running user SQL (layers, tiles) returns 503 invalid_config
        const roleModeError = RoleModeError()
        if (roleModeError) { console.error("[CONFIG]", clc.red(`${roleModeError}. Layers and tiles respond 503 until it is fixed.`)) }
        // SECURITY (authentication): strict mode without a key is blocked by default (layers and tiles return 503). With
        // allow_keyless_strict: true it is not blocked but reported as [SECURITY]. Only for default: servers.ts reports tenants
        // with auth: none at startup and reload.
        if (!TenantMark()) {
            const keylessStrictError = KeylessStrictError()
            if (keylessStrictError) { console.error("[CONFIG]", clc.red(`${keylessStrictError}. Layers and tiles respond 503 until it is fixed.`)) }
            else if (GetSqlMode() === "strict" && AuthMode() === "none" && !IsServeMode() && AllowsKeylessStrict()) {
                console.warn("[SECURITY]", clc.yellow(`${ConfigLabel()} allow_keyless_strict: true: strict mode accepts management requests without a key (TILE_SERVER_AUTH=none). `
                    + "Any caller can choose a layer's DB role, so the pg_role boundary does not hold; keep tile-server on an internal network or restrict it in front."))
            }
            // SECURITY (authentication): strict mode with a weak key is blocked by default (layers and tiles return 503). With
            // allow_weak_key: true it is not blocked but reported as [SECURITY]. Only env TILE_SERVER_API_KEY (default) is checked:
            // tenants store api_key_sha256, and a hash cannot tell whether the key is weak.
            const weakKeyError = WeakKeyStrictError()
            if (weakKeyError) { console.error("[CONFIG]", clc.red(`${weakKeyError}. Layers and tiles respond 503 until it is fixed.`)) }
            else if (GetSqlMode() === "strict" && AuthMode() === "key" && !IsServeMode() && AllowsWeakKey() && IsWeakTileServerApiKey(TileServerApiKey())) {
                console.warn("[SECURITY]", clc.yellow(`${ConfigLabel()} allow_weak_key: true: strict mode with a weak TILE_SERVER_API_KEY (shorter than 32 characters, or the example value). `
                    + "Anyone who guesses it becomes the tile-server admin and can choose a layer's DB role; use a long random value (openssl rand -hex 32)."))
            }
        }
        // role_mode: ignore does not use layer pg_roles, so checks that assume them (CREATE, SET ROLE, render user switching) are skipped
        const ignoresPgRole = !roleModeError && IgnoresPgRole()
        if (!ignoresPgRole) {
            await warnRolesWithoutCacheCreate().catch(e => console.warn("[CONFIG]", "failed to check CREATE on the cache table schema", (e as Error)?.message))
            await warnConnectionUserLayers().catch(e => console.warn("[CONFIG]", "failed to check SET ROLE to the DB roles of layers", (e as Error)?.message))
        }
        // Whether strict mode login roles reach only their pg_role, and the PG version
        await WarnRoleLogins(who)
        // Render user (only simple mode with one set): whether RESET ROLE lands on a role that owns nothing, and whether it can switch to layer pg_roles
        const renderUser = await WarnRenderUser(who)
        if (renderUser) { await warnRenderUserLogin(renderUser, run) }
        if (renderUser && !ignoresPgRole) { await warnRenderUserLayers(renderUser).catch(e => console.warn("[CONFIG]", "failed to check the render user against layers", (e as Error)?.message)) }
        if (ignoresPgRole) { await warnIgnoreRoleMode(renderUser).catch(e => console.warn("[CONFIG]", "failed to check the render user for role_mode: ignore", (e as Error)?.message)) }
        // SECURITY (authentication): TILE_SERVER_AUTH=none without a render user lets anyone send user SQL that can go back to
        // tile-server's connection user (not repeated for role_mode: ignore, reported above). A render user that cannot log in is
        // reported by warnRenderUserLogin. Env TILE_SERVER_AUTH only applies to default; tenants with auth: none are reported
        // when servers.yaml is read (servers.ts).
        if (!TenantMark() && AuthMode() === "none" && !renderUser && !ignoresPgRole && GetSqlMode() !== "strict") {
            console.warn("[SECURITY]", clc.yellow(`TILE_SERVER_AUTH=none without a render user (${ConfigLabel()} render): anyone who can reach tile-server can send user SQL, and it can leave the layer's DB role (RESET ROLE) and act as tile-server's DB user, which owns the tile-server tables. Set a render user.`))
        }
    } catch (e) {
        // The connection was switched during the check (it runs again for the new one). The caller (afterDbApplied) ends quietly
        if (IsDbSwitchedError(e)) { throw e }
        console.warn("[CONFIG]", "failed to check the DB setup", (e as Error)?.message)
    }
}

/**
 * Reconciles layer generations (at startup and after switching the connection; queues rebuilds, so it needs Redis): rebuilds cache
 * tables with legacy names and, in strict mode, generations not built over the login connection. Running it after a switch too keeps a
 * simple-mode DB switched to strict mode from serving built_with_login=false generations until restart.
 */
export const ReconcileLayers = async (): Promise<void> => {
    // If the connection is switched midway, leave without logging (the caller handles it; it runs again for the new one)
    const report = (what: string) => (e: unknown): void => {
        if (IsDbSwitchedError(e)) { throw e }
        console.error("[Worker]", what, e)
    }
    await RenameLegacyCacheTables().catch(report("failed to rebuild legacy cache tables"))
    await RebuildLayersForRoleLogin().catch(report("failed to queue rebuilds for the login connection"))
}
