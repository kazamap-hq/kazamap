import clc from "cli-color"
import _ from "ansuko"
import { AppConfig } from "kazamap-shared/types/setup"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { GetSqlMode, ValidConfig } from "kazamap-shared/helpers/db"
import { FetchTileServerConnection, TileServerAvailable } from "@src/manager/setup/tile_server"

/**
 * SECURITY (tile server): api watches its tile-server and blocks layer writes while it is loose. tile-server stays able to run standalone,
 * so nothing is added to it; api enforces this on its own side. Loose = not in strict mode, or accepting management requests without a
 * key (keyless, so the key is not a boundary). A loose tile-server serves values the owner's role can read through unauthenticated
 * GET /tiles (pg_role is not a boundary).
 * Enforced only by an api in strict mode (protections are enforced only in strict mode). tile_server.allow_loose: true in app.yaml turns
 * it off, at the operator's own risk.
 */

/** Interval for rechecking the tile-server (so later changes are noticed, not only at startup). Only new writes are blocked */
const RECHECK_INTERVAL_MS = 3 * 60_000
/** How long a remembered verdict is trusted. Past this, it is fetched again right before a write (so it still closes if the recheck stops) */
const VERDICT_TTL_MS = RECHECK_INTERVAL_MS + 60_000

/** State of the tile-server. loose = not strict, or accepts management requests without a key. at = when checked (ms) */
type Verdict = { loose: boolean, at: number }
let verdict: Verdict | null = null
/** Last reported looseness, so [CONFIG] is not logged on every recheck (true = reported loose, false = reported fixed, null = not yet) */
let lastWarnedLoose: boolean | null = null
/** Reports once that writes passed while /connection could not be read and strictness was unverified. Reset once it can be read */
let lastWarnedUnverified = false

/** Body of GET /connection (only what the looseness check uses) */
type TileConnection = { sql_mode?: unknown, keyless?: unknown }

/** tile_server.allow_loose in app.yaml (an explicit opt-out). Not looked at by an api in simple mode */
export const AllowsLooseTileServer = (): boolean => (GetConfig<AppConfig>("app") || {}).tile_server?.allow_loose === true

/** Whether a GET /connection body is loose: not strict mode, or keyless (accepts management requests without a key) */
const looseOf = (tile: TileConnection): boolean => tile.sql_mode !== "strict" || tile.keyless === true

/** Reason for looseness (for the log) */
const looseReason = (tile: TileConnection): string =>
    tile.sql_mode !== "strict" ? `sql_mode: "${tile.sql_mode}"` : "accepts management requests without a key"

/**
 * Remembers a GET /connection result (called from CheckTileServerConnection at startup and from the recheck). When api is strict and
 * the tile-server is loose, logs [CONFIG] in red (not with allow_loose, which was already reported with [SECURITY] at startup).
 * Only logs when the state changes, not on every recheck.
 */
export const RecordTileVerdict = (tile: TileConnection | null): void => {
    if (!tile) { return }
    lastWarnedUnverified = false // Readable now, so reset the "unverified" notice (it is logged again the next time reading fails)
    const loose = looseOf(tile)
    verdict = { loose, at: Date.now() }
    if (GetSqlMode() !== "strict" || AllowsLooseTileServer()) { return }
    if (loose && lastWarnedLoose !== true) {
        console.error("[CONFIG]", clc.red(`the api is in strict mode but the tile-server is loose (${looseReason(tile)}), so the pg_role boundary does not hold. `
            + "New layers, updates, refreshes, seeds and exports respond 503 tile_server_not_strict until the tile-server is strict with a key. "
            + "Set tile_server.allow_loose: true in app.yaml to accept this at your own risk."))
        lastWarnedLoose = true
    } else if (!loose && lastWarnedLoose === true) {
        console.info("[CONFIG]", "the tile-server is strict again; layer writes are allowed")
        lastWarnedLoose = false
    }
}

/** Forgets the verdict (on a database connection change, which may change the tile-server's settings too) */
export const ForgetTileVerdict = (): void => {
    verdict = null
    lastWarnedLoose = null
    lastWarnedUnverified = false
}

/**
 * Reports once that a write passed while the tile-server's strictness was unverified (/connection unreachable or not 2xx), so the cost
 * of failing open is visible to the operator. RecordTileVerdict resets it once readable; it is logged again when reading fails again.
 */
const warnTileStrictnessUnverified = (): void => {
    if (lastWarnedUnverified) { return }
    lastWarnedUnverified = true
    console.warn("[CONFIG]", clc.yellow("the api is in strict mode but could not read the tile-server's GET /connection, so its strictness is unverified. "
        + "Layer writes are allowed (fail-open); if the tile-server is actually loose, owner-role values can leak through anonymous /tiles until it is reachable again (48 S2)."))
}

/**
 * SECURITY (tile server): whether new writes to tile-server must be blocked (checked before fetchTileServer). true (block) while api is
 * strict and the tile-server is loose. Fetches again when the verdict is stale. Does not block when unreachable or unreadable (an
 * unreachable tile-server makes the real request fail with 503 tile_server_unavailable anyway); it closes only on evidence of looseness.
 * Always false for an api in simple mode, with allow_loose, or without a tile-server.
 * When changing: this is deliberately fail-open; keep warnTileStrictnessUnverified so the operator sees it.
 */
export const TileWriteBlocked = async (): Promise<boolean> => {
    if (GetSqlMode() !== "strict" || AllowsLooseTileServer() || !TileServerAvailable()) { return false }
    if (!verdict || Date.now() - verdict.at > VERDICT_TTL_MS) {
        const tile = await _.swallow(() => FetchTileServerConnection())
        if (tile) { RecordTileVerdict(tile) }
        // Unreadable: passes with strictness unverified (fail-open). Not reported when already known loose (verdict.loose), which gives 503 below
        else if (verdict?.loose !== true) { warnTileStrictnessUnverified() }
    }
    return verdict?.loose === true
}

let started = false
/**
 * Keeps rechecking periodically that the tile-server is not loose (call once at startup), so switching it back to simple mode or
 * replacing it later is noticed. If unreachable, the verdict just goes stale (it is fetched again right before a write).
 * Runs even when api is in simple mode (so it applies after switching to strict and restarting).
 */
export const StartTileStrictRecheck = (): void => {
    if (started || !TileServerAvailable()) { return }
    started = true
    void (async () => {
        for (;;) {
            await new Promise(resolve => setTimeout(resolve, RECHECK_INTERVAL_MS).unref())
            if (!ValidConfig()) { continue }
            const tile = await _.swallow(() => FetchTileServerConnection())
            if (tile) { RecordTileVerdict(tile) }
        }
    })()
}

/** Startup: logs [SECURITY] when api is strict and allow_loose is set (states that the opt-out is at the operator's own risk) */
export const WarnTileServerAllowLoose = (): void => {
    // Before setup (no db.yaml) sql_mode cannot be read (GetSqlMode would throw and stop startup). Strict mode is reported on the first start after setup
    if (!ValidConfig()) { return }
    if (GetSqlMode() === "strict" && AllowsLooseTileServer() && TileServerAvailable()) {
        console.warn("[SECURITY]", clc.yellow("app.yaml tile_server.allow_loose is set: the api will not block layer writes even if the tile-server is loose "
            + "(not strict, or keyless). A loose tile-server leaks owner-role values through anonymous /tiles (48 S2)."))
    }
}

/**
 * Whether the destination is loopback or a compose service name (an inner closed network). There is nobody to sniff plaintext http
 * there, so no warning. A compose service name is a single label (no dot); loopback is localhost / 127.0.0.0/8 / ::1. A closed inner
 * network cannot be detected reliably, so anything else (real host names with dots, IPs) is treated as possibly outside and reported
 * (not blocked).
 */
const isLoopbackOrComposeService = (host: string): boolean => {
    const h = host.toLowerCase()
    if (h === "localhost" || h === "::1") { return true }
    if (/^127\./.test(h)) { return true }
    return !h.includes(".") // No dot: treated as a compose service name (tile-server and the like)
}

/**
 * SECURITY (tile server): at startup, logs [SECURITY] when api calls tile-server over plaintext http to something other than loopback or
 * a compose service name. Whoever sniffs the shared key (TILE_SERVER_API_KEY) on the wire becomes the tile-server admin.
 * Not blocked: a closed inner network cannot be detected reliably, and the risk of an open setup belongs to whoever set it up.
 * Goes away with https, or with the tile-server on an inner network.
 */
export const WarnTileServerPlaintextHttp = (): void => {
    if (!TileServerAvailable()) { return }
    const url = _.trim(process.env.TILE_SERVER_INTERNAL_URL)
    let parsed: URL
    try { parsed = new URL(url) } catch { return }
    if (parsed.protocol !== "http:" || isLoopbackOrComposeService(parsed.hostname)) { return }
    console.warn("[SECURITY]", clc.yellow(`the api calls the tile-server over plaintext http (${parsed.host}), so the shared TILE_SERVER_API_KEY can be sniffed on the wire; `
        + "anyone who captures it becomes the tile-server admin (48 S3). Use https, or keep the tile-server on a loopback / private compose network."))
}
