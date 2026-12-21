import _ from "ansuko"

/**
 * Role of the process. `all`: everything as usual. `serve`: serving only (endpoints open to guests and the prefetch worker).
 * `manage` may be split out in the future, so checks are written against a set.
 */
export type TileServerMode = "all" | "serve"
const MODES: string[] = ["all", "serve"]

/**
 * `TILE_SERVER_MODE` from the env. Omitted or empty means `all`. An unknown value returns null (app.ts stops at startup: silently falling back to all
 * would expose management endpoints on a task meant to be serve-only).
 */
export const ServerMode = (): TileServerMode | null => {
    const mode = _.trim(process.env.TILE_SERVER_MODE).toLowerCase() || "all"
    return MODES.includes(mode) ? mode as TileServerMode : null
}

/** Whether this is serve-only (`serve`): no management endpoints, keys, workers (except prefetch) or migrate. */
export const IsServeMode = (): boolean => ServerMode() === "serve"
