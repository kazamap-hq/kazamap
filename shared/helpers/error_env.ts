import { CurrentTenant, First, GetSqlMode } from "./db"
import type { ErrorReportEnv } from "../types/error_report"

// The server environment fields of an error record that are read from the DB. Shared by the API (ServerErrorEnv) and tile-server (manager/error_report.ts).
// tile-server has a different DB per tenant, so the cache is kept per tenant

/** Re-read interval (connection changes and PostGIS upgrades take effect after this) */
const ENV_TTL_MS = 10 * 60 * 1000
const cache = new Map<string, { at: number, env: ErrorReportEnv }>()

/** PostgreSQL major version, PostGIS major.minor version and simple/strict mode. Fields that could not be read are omitted */
export const DbErrorEnv = async (): Promise<ErrorReportEnv> => {
    const key = CurrentTenant() ?? ""
    const hit = cache.get(key)
    if (hit && Date.now() - hit.at < ENV_TTL_MS) { return hit.env }
    const env: ErrorReportEnv = {}
    const v = await First<{ num: string, postgis: string | null }>(
        `SELECT pg_catalog.current_setting('server_version_num') AS num,
                (SELECT e.extversion FROM pg_catalog.pg_extension e WHERE e.extname = 'postgis') AS postgis`,
    ).catch(() => null)
    const major = Math.floor(Number(v?.num) / 10000)
    if (major > 0) { env.pg = String(major) }
    const postgis = v?.postgis?.match(/^(\d+)\.(\d+)/)
    if (postgis) { env.postgis = `${postgis[1]}.${postgis[2]}` }
    env.mode = GetSqlMode()
    cache.set(key, { at: Date.now(), env })
    return env
}
