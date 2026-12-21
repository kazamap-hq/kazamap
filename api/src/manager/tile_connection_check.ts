import clc from "cli-color"
import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { GetSqlMode, ValidConfig } from "kazamap-shared/helpers/db"
import { WarnSystemSchemaAcl } from "kazamap-shared/helpers/schema_acl"
import { AnyObject } from "kazamap-shared/types"
import { FetchTileServerConnection, ReceiveTileServerSchemas, TileServerAvailable } from "@src/manager/setup/tile_server"
import { RecordTileVerdict } from "@src/manager/tile_strict_guard"

// Startup checks against tile-server's GET /connection: schema names, sql_mode mismatch, and the system schema ACL warning.

/**
 * Retry interval (tile-server may come up after api), and the number of attempts before reporting it unreachable
 * (retries continue after the report).
 */
const INTERVAL_MS = 30_000
const WARN_AFTER_ATTEMPTS = 10

/** Call counter. When called again after a database switch, the earlier run (still retrying) stops (same pattern as run in tile_role_resend.ts) */
let run = 0

/**
 * Reads tile-server's GET /connection at startup and after a database switch. Retries after a pause while tile-server is unreachable.
 * - Receives tile-server's schema and cache table schema names and excludes them from scans and import targets
 *   (so a different name in tile-server's db.yaml is still excluded). Keeps the env names while unreachable.
 * - Logs when sql_mode differs from api's (strict mode must be on both api and tile-server; one alone is no boundary). Does not stop
 *   anything, so fixing tile-server's settings needs no api rebuild.
 *   The database connection user is not compared: strict mode no longer sends api's connection user as pg_role for layers of users
 *   without a pg_role (no role is 403 role_required), so the same user is not required.
 * The response is { rows: [body] } (FetchTileServerConnection).
 * Does nothing before setup (no db.yaml); schema names then come from what setup passed to tile-server (InitialTileServer).
 */
export const CheckTileServerConnection = async (): Promise<void> => {
    if (!TileServerAvailable() || !ValidConfig()) { return }
    const mine = ++run
    // Retries without a limit until reached, so a tile-server that comes up late still delivers its names
    for (let i = 1; ; i++) {
        const tile = await _.swallow(() => FetchTileServerConnection())
        if (mine !== run) { return }
        // sql_mode is read at comparison time, so a settings change while waiting is picked up
        const strict = GetSqlMode() === "strict"
        if (tile) {
            ReceiveTileServerSchemas(tile)
            if (_.isNil(tile.user)) {
                // tile-server cannot reach its own database
                console.warn("[CONFIG]", "the tile-server could not read its DB user (is its DB reachable?)")
            }
            // Remembers sql_mode and keyless, and in strict mode logs [CONFIG] when tile-server is loose (not strict, or accepts management
            // requests without a key). Also used by the check before writes; the periodic recheck is StartTileStrictRecheck
            RecordTileVerdict(tile)
            // The opposite mismatch: tile-server in strict mode does not serve layers without a role (403 role_required),
            // so maps of users without a role do not show
            if (!strict && tile.sql_mode === "strict") {
                console.warn("[CONFIG]", clc.yellow(`the api is in simple mode but the tile-server is in strict mode; maps of layers without a pg_role fail with 403. Use the same sql_mode on both.`))
            }
            return
        }
        if (i === WARN_AFTER_ATTEMPTS) {
            console.warn("[CONFIG]", strict
                ? "could not reach the tile-server to check its sql_mode (strict mode must be set on both) and its schema names; still retrying"
                : "could not reach the tile-server to read its schema names; using the last received names (or TILE_SERVER_SYSTEM_SCHEMA) and still retrying")
        }
        await new Promise(resolve => setTimeout(resolve, INTERVAL_MS).unref())
    }
}

/**
 * Interval and attempts for WarnApiSystemSchemaAcl waiting for tile-server (with compose, api may start before tile-server).
 * About 1 minute in total if tile-server refuses connections at once. If there is no answer (a silent host), each attempt also waits for
 * FetchTileServerConnection's 10-second cutoff, up to just under 3 minutes.
 */
const ACL_WAIT_INTERVAL_MS = 5_000
const ACL_WAIT_ATTEMPTS = 12

/** Call counter. When called again while waiting (after setup or a database switch), the earlier run stops (same pattern as run above) */
let aclRun = 0

/**
 * SECURITY (privileges): api's WarnSystemSchemaAcl (at startup, after setup, after a database switch). When tile-server connects to the
 * same PG (host, port) as api with a different user, that user is not listed in the "member of the owner role" warning: as the
 * existing-database guide says, it needs SET to the app user, so it reaches the owner through the app user. It reaches the same roles as
 * api's connection user, and revoking that would stop maps from showing.
 * While tile-server is unreachable it waits between attempts (ACL_WAIT_*), so an api that starts first does not recommend revoking a
 * GRANT that is needed. The render user is treated the same way (see the comment below).
 * If it is still unreachable, tile-server cannot read its own connection user, or it connects elsewhere (role names are per cluster),
 * nothing is excluded (falls to the side that warns). Setups without a tile-server do not wait.
 * The public and ACL CREATE warnings have nothing to do with tile-server, so they are logged first, without waiting.
 */
export const WarnApiSystemSchemaAcl = async (): Promise<void> => {
    if (!ValidConfig()) { return }
    const mine = ++aclRun
    await WarnSystemSchemaAcl("api", undefined, [], "creators")
    if (mine !== aclRun) { return }
    let tile: AnyObject | null = null
    for (let i = 1; TileServerAvailable() && i <= ACL_WAIT_ATTEMPTS; i++) {
        tile = await _.swallow(() => FetchTileServerConnection()) ?? null
        if (mine !== aclRun) { return }
        // A tile-server that answers but has not reached its database yet (user is null) is waited for like an unreachable one,
        // so the warning is not logged with its connection user still listed
        if (tile && !_.isNil(tile.user)) { break }
        if (i < ACL_WAIT_ATTEMPTS) { await new Promise(resolve => setTimeout(resolve, ACL_WAIT_INTERVAL_MS).unref()) }
        if (mine !== aclRun) { return }
    }
    const target = tile?.target as AnyObject | undefined
    const db = (GetConfig<AnyObject>("db") || {}) as AnyObject
    const sameServer = !!target?.host && target.host === db.host && (_.toNumber(target.port) ?? 5432) === (_.toNumber(db.port) ?? 5432)
    // The render user (returned only when tile-server uses it in simple mode) is also not listed when api is in simple mode, for the same
    // reason: layers of users without a role need SET to api's connection user, which reaches the same roles (api in simple mode runs user
    // SQL as its connection user). This is for setups where tile-server connects with a different user (the existing-database guide).
    // Revoking it still shows maps, but those layers then run on tile-server's connection and lose the protection. With tile-server on the
    // same user as api the guide says not to grant it, and tile-server's startup [SECURITY] reports it if granted.
    // An api in strict mode never sends its connection user as pg_role, so there it is listed as an unneeded membership.
    const expected = sameServer ? _.compact([tile?.user, GetSqlMode() !== "strict" && tile?.render_user]).filter(u => _.isString(u)) as string[] : []
    await WarnSystemSchemaAcl("api", undefined, expected, "members")
}
