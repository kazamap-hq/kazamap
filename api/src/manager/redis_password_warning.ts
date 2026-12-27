import clc from "cli-color"
import _ from "ansuko"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { GetSqlMode, ValidConfig } from "kazamap-shared/helpers/db"
import { ParseRedisUrl } from "kazamap-shared/setup/connection"

// Startup warning for Redis without a password in strict mode.

/**
 * SECURITY (Redis): at startup in strict mode, logs [SECURITY] when Redis has no password (only warns; nothing is enforced).
 * Checks the app Redis (password in redis.yaml) and the tile Redis passed by env (the password in TILE_SERVER_REDIS_URL).
 * The app Redis holds sessions and import queues, and the tile Redis holds tile-server's queues and scheduled restarts,
 * so anyone on the same network who reaches them can read and write. A URL that is set but cannot be read is reported too (without its value).
 */
export const WarnRedisWithoutPassword = (): void => {
    // Before setup (no db.yaml) sql_mode cannot be read. Strict mode is reported on the first start after setup
    if (!ValidConfig() || GetSqlMode() !== "strict") { return }
    const missing: string[] = []
    const app = _.swallow(() => GetConfig("redis")) as { host?: string, password?: string } | undefined
    if (app?.host && _.isEmpty(_.trim(app.password ?? ""))) { missing.push("the app Redis (redis.yaml has no password)") }
    const tile = ParseRedisUrl(process.env.TILE_SERVER_REDIS_URL)
    if (tile && !tile.password) { missing.push("the tile Redis (TILE_SERVER_REDIS_URL has no password)") }
    if (!tile && _.trim(process.env.TILE_SERVER_REDIS_URL)) {
        console.warn("[SECURITY]", clc.yellow("strict mode, but TILE_SERVER_REDIS_URL cannot be read, so whether the tile Redis has a password was not checked. "
            + "Write it as redis://user:password@host:port/db (percent-encode special characters in the password, e.g. % as %25)."))
    }
    if (missing.length === 0) { return }
    console.warn("[SECURITY]", clc.yellow(`strict mode, but ${missing.join(" and ")}: anyone who reaches Redis can read sessions and change queues. `
        + "Set a password on Redis (requirepass or an ACL user) and write it in redis.yaml / the URL."))
}
