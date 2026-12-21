import { AnyObject } from "kazamap-shared/types";
import { CheckConfigFunc, SetupFunc } from "./type";
import _ from "ansuko"
import { WriteConfig } from "./write_config";
import { AppConfig } from "kazamap-shared/types/setup"
import { Get as GetConfig } from "kazamap-shared/helpers/config"
import { PLUGIN_ID_RE } from "kazamap-shared/plugin/types"
import { MapConfigErrors, ParseMapView } from "kazamap-shared/types/map"
import { BuiltinBasemaps } from "kazamap-shared/plugin/registry"
import { ActiveRegions } from "@src/manager/regions"
import { ACCESS_ROLES, SQL_WRITE_ROLES } from "kazamap-shared/types/queries"
import { PublicUrlError } from "kazamap-shared/setup/public_url"
import { MAP_RASTER_URLS } from "kazamap-shared/types/setup"
import { EXPORT_ACCESS_VALUES } from "kazamap-shared/types/layers"

// App section of the setup (app.yaml): checks its shape and writes it.
/** Minimum length of the monitoring token (status.token in app.yaml) */
export const STATUS_TOKEN_MIN_LENGTH = 16

/** Checks app.yaml's shape. Unknown values for access settings are rejected here; at runtime they fall back to the closed side. */
export const CheckAppConfig: CheckConfigFunc = async (config) => {
    if (!config) {
        return "NOT_DEFINED"
    }

    if (!_.has(config, "cors")) {
        console.error("SETUP", "Check App Config: Cors not defined")
        return "invalid_parameter"
    }
    if (!_.has(config, "tile_server_endpoint")) {
        console.error("SETUP", "Check App Config: TileServerEndpoint not defined")
        return "invalid_parameter"
    }

    // Regions in use are a list of region pack ids. Ids not in the build are warned about and ignored at startup (not rejected here)
    if (_.has(config, "regions") && !(Array.isArray(config.regions) && config.regions.every((r: unknown) => typeof r === "string" && PLUGIN_ID_RE.test(r)))) {
        console.error("SETUP", "Check App Config: regions must be an array of region pack ids")
        return "invalid_parameter"
    }
    // The system's default language
    if (_.has(config, "default_locale") && typeof config.default_locale !== "string") {
        console.error("SETUP", "Check App Config: default_locale must be a string")
        return "invalid_parameter"
    }

    // The map's initial view: center and zoom, or a bbox
    if (_.has(config, "map.default_view") && !ParseMapView(_.get(config, "map.default_view"))) {
        console.error("SETUP", "Check App Config: map.default_view must be { center: [lon, lat], zoom } or { bbox: [west, south, east, north] }")
        return "invalid_parameter"
    }

    // Basemap definitions and per-purpose defaults. What GET /system/map only warns about and drops is rejected on save
    // (basemaps can be added from the screen). Built-ins are those of the regions in the config being saved
    // (a save that changes the country or region compares against the chosen pack's built-ins).
    const mapErrors = MapConfigErrors(_.get(config, "map"), BuiltinBasemaps(ActiveRegions(config as AppConfig)).map(b => b.id))
    if (mapErrors.length) {
        console.error("SETUP", "Check App Config: invalid map", mapErrors.join("; "))
        return "invalid_parameter"
    }

    // SECURITY (SQL writes): writes from the query tab. Unknown values are rejected (at runtime they fall back to closed; SqlWriteAccessSetting)
    if (_.has(config, "sql_write_access") && !_.isNil(config.sql_write_access)
        && !(typeof config.sql_write_access === "string" && Object.hasOwn(SQL_WRITE_ROLES, config.sql_write_access))) {
        console.error("SETUP", "Check App Config: sql_write_access must be none or admin")
        return "invalid_parameter"
    }

    // SECURITY (authentication): the monitoring token. A string of 16 or more characters unless it is an environment variable reference
    // (a short token must not open the details)
    if (_.has(config, "status.token") && !_.isNil(_.get(config, "status.token"))) {
        const token = _.get(config, "status.token")
        if (typeof token !== "string" || (!/^\$\{[A-Za-z0-9_]+\}$/.test(token.trim()) && token.trim().length < STATUS_TOKEN_MIN_LENGTH)) {
            console.error("SETUP", `Check App Config: status.token must be a string of ${STATUS_TOKEN_MIN_LENGTH} or more characters (or \${KZ_ENV_…})`)
            return "invalid_parameter"
        }
    }

    // SECURITY (secrets): the screen URL. Origin only. ${...} only when it is exactly ${KZ_ENV_PUBLIC_URL}
    // (other environment variables must not be shown on screens or in mail)
    const publicUrlError = PublicUrlError(_.get(config, "public_url"))
    if (publicUrlError) {
        console.error("SETUP", publicUrlError === "env_name"
            ? "Check App Config: public_url may only use ${KZ_ENV_PUBLIC_URL}"
            : "Check App Config: public_url must be an origin (http(s)://host[:port])")
        return "invalid_parameter"
    }

    // Public links: whether they are allowed, and the role name used for the check in strict mode
    if (_.has(config, "public_link") && !_.isNil(config.public_link) && typeof config.public_link !== "boolean") {
        console.error("SETUP", "Check App Config: public_link must be a boolean")
        return "invalid_parameter"
    }
    if (_.has(config, "public_link_role") && !_.isNil(config.public_link_role) && !(typeof config.public_link_role === "string" && config.public_link_role.trim())) {
        console.error("SETUP", "Check App Config: public_link_role must be a role name")
        return "invalid_parameter"
    }

    // The id of how per-map raster tile URLs are built
    if (_.has(config, "map_raster_url") && !_.isNil(config.map_raster_url) && !(MAP_RASTER_URLS as readonly unknown[]).includes(config.map_raster_url)) {
        console.error("SETUP", `Check App Config: map_raster_url must be one of ${MAP_RASTER_URLS.join(", ")}`)
        return "invalid_parameter"
    }

    // SECURITY (authorization): who may export. Unknown values are rejected
    // (at runtime export falls back to admin and data_export to user; export_access.ts)
    for (const key of ["export.access", "data_export.access"]) {
        const v = _.get(config, key)
        if (!_.isNil(v) && !(EXPORT_ACCESS_VALUES as unknown[]).includes(v)) {
            console.error("SETUP", `Check App Config: ${key} must be one of ${EXPORT_ACCESS_VALUES.join(", ")}`)
            return "invalid_parameter"
        }
    }

    // SECURITY (authorization, API keys): roles that may use API keys. Unknown values are rejected (at runtime it falls back to user; api_keys.ts)
    const apiKeyAccess = _.get(config, "api_key.access")
    if (!_.isNil(apiKeyAccess) && !(typeof apiKeyAccess === "string" && Object.hasOwn(ACCESS_ROLES, apiKeyAccess))) {
        console.error("SETUP", `Check App Config: api_key.access must be one of ${Object.keys(ACCESS_ROLES).join(", ")}`)
        return "invalid_parameter"
    }

    // Do not block layer writes when the tile-server is loosely configured. Boolean only (at the operator's own risk; logged as [SECURITY] at startup)
    if (_.has(config, "tile_server.allow_loose") && !_.isNil(_.get(config, "tile_server.allow_loose")) && typeof _.get(config, "tile_server.allow_loose") !== "boolean") {
        console.error("SETUP", "Check App Config: tile_server.allow_loose must be a boolean")
        return "invalid_parameter"
    }

    // TODO: check the format of cors and tile_server_endpoint

    return true
}

/**
 * Writes app.yaml. It has many sections (import, ai, notify, ...; AppConfig in shared/types/setup.ts). Picking only what the setup
 * chooses (cors, tile_server_endpoint, map) would drop the other sections passed in, so everything passed is written as is.
 * When overwriting (PUT /setup), the passed sections are laid over the existing app.yaml. Sections not passed are kept, and a section's
 * contents are replaced, not merged (deepmerge would duplicate arrays such as map.basemaps and notify.webhooks).
 * null sections are removed (like JSON Merge Patch; sent for sections deleted on the YAML tab of the settings screen, or when mail is turned off).
 */
export const UpdateAppConfig: SetupFunc = async (callback, config, options) => {
    const current = options?.overwrite ? GetConfig<AppConfig>("app", true) || {} : {}
    const before = (GetConfig<AppConfig>("app", true) || {}).map_raster_url ?? "random"
    try {
        const next = _.omitBy({ ...current, ...config }, _.isNull) as AppConfig
        WriteConfig("app.yaml", next, options?.overwrite, options?.encryptSecrets)
        // If the way map image URLs are built changed, resend every map style to change the URLs
        // (not awaited; before setup there is no database, so it does nothing)
        if ((next.map_raster_url ?? "random") !== before) {
            void import("../raster_style").then(m => m.ResendAllMapRasterStyles()).catch(e => console.warn("SETUP", "could not resend the map raster styles", (e as Error)?.message))
        }
        return true
    } catch (e) {
        console.error("SETUP", "Update App Config Write Error", e)
        return "update_config_error"
    }
}

export const InitialApp: SetupFunc = async (callback) => {
    return true
}

export const UpdateApp: SetupFunc = async (callback) => {
    return true
}

export const CheckApp: SetupFunc = async (callback) => {
    // TODO: check cors? Probably nothing to check; check that the tile server is reachable
    return true
}