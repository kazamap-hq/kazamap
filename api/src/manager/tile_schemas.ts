import _ from "ansuko"
import { Get as ConfigGet, Put as ConfigPut } from "kazamap-shared/helpers/config"
import { TileCacheSchemaName } from "kazamap-shared/helpers/schema_acl"
import { IsPublicSchema } from "kazamap-shared/helpers/owner_role"

// System schemas tile-server uses. api's config does not hold them, so they come from tile-server's GET /connection (UseTileServerSchemas,
// at startup and after setup); this way a different name in tile-server's db.yaml is still excluded from scans and import targets.
// The received names are also kept in tile_schemas.yaml in CONFIG_DIR, so a restarted api does not fall back to the env names
// until tile-server is reachable again.
let tileServerSchemas: { system: string, cache: string } | null = null

/** File holding the kept names (CONFIG_DIR/tile_schemas.yaml) */
const STORE_KEY = "tile_schemas"

const storedSchemas = (): { system: string, cache: string } | null => {
    const stored = _.swallow(() => ConfigGet<{ system?: unknown, cache?: unknown }>(STORE_KEY)) || null
    // system can be empty (a legacy setup with tile-server in public; see UseTileServerSchemas)
    return _.isString(stored?.system) && _.isString(stored?.cache) && stored.cache
        ? { system: stored.system, cache: stored.cache } : null
}

/** Uses the schema names received from tile-server (cache table schema defaults to system + _cache). Writes the file only when they change */
export const UseTileServerSchemas = (system: string, cache?: string | null): void => {
    // public (a legacy setup with tile-server in public) is never excluded, or users' tables would drop out of scans.
    // system is kept empty (matches no schema name). The dedicated cache table schema (public_cache) is still excluded,
    // so it does not show up as a scan or import target.
    const isPublic = IsPublicSchema(system)
    if (isPublic) {
        console.warn("[CONFIG]", `the tile-server's system_schema is "public"; it is not excluded from the scan. Move the tile-server's tables to their own schema.`)
    }
    const next = { system: isPublic ? "" : system, cache: cache || TileCacheSchemaName(system) }
    tileServerSchemas = next
    if (!_.isEqual(storedSchemas(), next) && !_.swallow(() => ConfigPut(STORE_KEY, next))) {
        console.warn("[CONFIG]", "failed to store the tile-server schema names", STORE_KEY)
    }
}

/** tile-server's system schema from env (the default setup passes to tile-server; same as tile-server's bootstrap_config.ts) */
export const EnvTileSystemSchema = (): string => _.trim(process.env.TILE_SERVER_SYSTEM_SCHEMA) || "kazamap_tile"

/** Received names (this process) -> kept names -> env, in that order. Kept names are read once per process (not again if missing) */
let storedRead = false
const currentSchemas = () => {
    if (!tileServerSchemas && !storedRead) {
        storedRead = true
        tileServerSchemas = storedSchemas()
    }
    return tileServerSchemas
}

/**
 * tile-server's system schema (treated as a kazamap system schema: no user tables are created in it and it is never an import target).
 * Empty in a legacy setup with tile-server in public (nothing excluded).
 */
export const TileSystemSchema = (): string => currentSchemas()?.system ?? EnvTileSystemSchema()
/** tile-server's dedicated cache table schema. Excluded from scans and schema lists */
export const TileCacheSchema = (): string => currentSchemas()?.cache ?? TileCacheSchemaName(TileSystemSchema())
