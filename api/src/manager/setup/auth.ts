import { AnyObject } from "kazamap-shared/types";
import { CheckConfigFunc, SetupFunc } from "./type";
import * as oidcClient from "openid-client"
import { WriteConfig } from "./write_config";
import { resetAuthConfigCache } from "@manager/auth_config"
import { ExpandEnv, MissingEnvOf } from "@src/manager/util"
import _ from "ansuko"
import { ReadNewUser } from "@src/manager/new_user"
import { FirstAdminPgRolesOf, type FirstAdminPgRoles, type FirstAdminPgRolesError } from "@src/manager/first_admin"
import { ReadSqlModeInput } from "kazamap-shared/setup/sql_mode"

// Auth section of the setup (auth.yaml): checks the sign-in method (OIDC discovery) and the first admin's roles, and writes auth.yaml.
/**
 * Turns new_user (the roles of users created automatically) into the auth.yaml shape. Not written when omitted or equal to the default
 * (user, no roles). The shape is checked earlier by CheckAuthConfig (INVALID_NEW_USER). Whether the roles are usable is not checked here
 * (POST /setup/valid_new_user and the screen show that).
 */
const newUserForYaml = (v: unknown): AnyObject | undefined => {
    const parsed = ReadNewUser(v)
    if (_.isString(parsed) || (parsed.role === "user" && !parsed.roles.length)) { return undefined }
    return {
        role: parsed.role,
        ...(parsed.roles.length ? { pg_roles: parsed.roles } : {}),
        ...(parsed.defaultRole ? { pg_role: parsed.defaultRole } : {}),
    }
}

/** Whether it is an absolute http(s) URL (empty is fine). A wrong logout URL would send every sign-out to the IdP's error page. */
const isHttpUrlOrEmpty = (value: unknown): boolean => {
    if (_.isEmpty(value)) { return true }
    if (typeof value !== "string") { return false }
    try {
        return ["http:", "https:"].includes(new URL(ExpandEnv(value)).protocol)
    } catch {
        return false
    }
}

/** Wait limit for the connection test (seconds). openid-client's default is 30 s, which would freeze the check screen (db and redis use 5 s). */
const DISCOVERY_TIMEOUT_SEC = 5

/** What OIDC discovery found (returned by POST /setup/valid_auth) */
export interface OidcDiscoveryResult {
    /** The issuer from discovery (after openid-client checked it equals issuer_url) */
    issuer: string
    /** Whether there is an RP-Initiated Logout endpoint. IdPs without one (Cognito, ...) need logout_url in auth.yaml. */
    endSessionEndpoint: boolean
}

/** OIDC keys that may be written as ${ENV} (same as expandSecrets in auth_config.ts) */
const OIDC_ENV_KEYS = ["issuer_url", "client_id", "client_secret", "logout_url", "post_logout_redirect_uri"]

/** The ${NAME}s in the OIDC values that the API's environment does not have (POST /setup/valid_auth returns the names) */
export const MissingOidcEnv = (config: AnyObject): string[] => MissingEnvOf(OIDC_ENV_KEYS.map(k => config[k]))

/**
 * Checks the shape of the OIDC settings and fetches discovery. Shared by CheckAuthConfig and valid_auth.
 * Returns a code, or what discovery found (never the discovery response itself).
 */
export const DiscoverOidc = async (config: AnyObject): Promise<OidcDiscoveryResult | string> => {
    // client_id is required too (openid-client throws on an empty client_id; sign-in uses it as well)
    if (!config.client_secret || !config.issuer_url || !config.client_id) { return "invalid_parameter" }
    // A variable missing from the API's environment expands to empty and would only show as a discovery failure, so return its own code first
    if (MissingOidcEnv(config).length) { return "AUTH_ENV_NOT_SET" }
    if (!isHttpUrlOrEmpty(config.logout_url) || !isHttpUrlOrEmpty(config.post_logout_redirect_uri)) { return "invalid_parameter" }
    let issuerUrl: URL
    try {
        issuerUrl = new URL(ExpandEnv(config.issuer_url))
    } catch {
        return "invalid_parameter"
    }
    // Check that discovery works before saving. Saving a wrong value would lock the admin out too
    try {
        const cfg = await oidcClient.discovery(issuerUrl, ExpandEnv(config.client_id), ExpandEnv(config.client_secret), undefined, { timeout: DISCOVERY_TIMEOUT_SEC })
        const metadata = cfg.serverMetadata()
        return { issuer: metadata.issuer, endSessionEndpoint: !!metadata.end_session_endpoint }
    } catch (e) {
        console.error("SETUP", "Check Auth Config: OIDC discovery failed", e)
        return "OIDC_DISCOVERY_FAILED"
    }
}

/**
 * SECURITY (privileges, first admin): from the setup input, the roles given to the first admin (oidc and firebase).
 * auth.first_admin ({ pg_roles, pg_role }) is checked against the input db's roles (strict mode; when created in the bundled database,
 * the ones added from create_roles, i.e. the db of BuildSetupConfigs).
 * When omitted, all roles. The default role is the first writable role created in the bundled database (access: write); otherwise widest
 * (what the caller found in the catalog with WidestFirstAdminRole, for an existing database; same as POST /setup/user); otherwise the first of roles.
 * The check step (CheckAuthConfig) only checks the shape, so it passes no widest. first_admin is not written to auth.yaml
 * (UpdateAuthConfig lists the keys it writes).
 */
export const SetupFirstAdminPgRoles = (
    auth: AnyObject | undefined, db: AnyObject | undefined, { widest }: { widest?: string } = {},
): FirstAdminPgRoles | null | FirstAdminPgRolesError => {
    const mode = ReadSqlModeInput(db)
    const roleNames = _.isString(mode) || !mode.roles ? null : Object.keys(mode.roles)
    const write = Array.isArray(db?.create_roles)
        ? (db.create_roles as AnyObject[]).find(r => _.isPlainObject(r) && r.access === "write")?.pg_role as string | undefined
        : undefined
    const preferred = write && roleNames?.includes(write) ? write : widest
    return FirstAdminPgRolesOf(auth?.first_admin, roleNames, { preferred })
}

/** Checks the auth section: the sign-in method's settings, new_user, the first admin's roles, and OIDC discovery. */
export const CheckAuthConfig: CheckConfigFunc = async (config, configs) => {
    if (!config.type) { return "invalid_parameter" }
    // The first admin's roles (oidc, firebase). password uses POST /setup/user, and with none everyone is admin, so they are not checked
    // (not written to auth.yaml either)
    const firstAdminRoles = () => {
        const r = SetupFirstAdminPgRoles(config, configs?.db)
        return _.isString(r) ? r : true
    }
    switch (config.type) {
        case "password":
            return true
        case "oidc": {
            if (_.isString(ReadNewUser(config.new_user))) { return "INVALID_NEW_USER" }
            const roles = firstAdminRoles()
            if (roles !== true) { return roles }
            const result = await DiscoverOidc(config)
            return _.isString(result) ? result : true
        }
        case "firebase":
            // The API uses only project_id (to build issuer and audience; auth_config.ts). api_key alone cannot build the issuer
            if (!config.project_id) { return "invalid_parameter" }
            if (_.isString(ReadNewUser(config.new_user))) { return "INVALID_NEW_USER" }
            return firstAdminRoles()
        case "none":
            return true
        default:
            break
    }
    return "invalid_parameter"
}

/** Writes auth.yaml with only the keys of the chosen sign-in method. */
export const UpdateAuthConfig: SetupFunc = async (callback, config, options) => {

    let data: AnyObject = {}
    
    switch (config.type) {
        case "password":
            data = {
                type: config.type,
                change_password_required: _.toBool(config.change_password_required) ?? undefined,
                min_length: _.toNumber(config.min_length) ?? undefined,
                upper_case_required: _.toBool(config.upper_case_required) ?? undefined,
                number_required: _.toBool(config.number_required) ?? undefined,
                symbol_required: _.toBool(config.symbol_required) ?? undefined,
            }
            break
        case "oidc":
            data = {
                type: config.type,
                client_secret: config.client_secret,
                issuer_url: _.valueOr(config.issuer_url, undefined),
                client_id: _.valueOr(config.client_id, undefined),
                scopes: _.valueOr(config.scopes, undefined),
                require_mfa: _.isBoolean(config.require_mfa) ? _.toBool(config.require_mfa) : _.valueOr(config.require_mfa, undefined),
                require_acr: _.valueOr(config.require_acr, undefined),
                max_age_seconds: _.toNumber(config.max_age_seconds) ?? undefined,
                logout_url: _.valueOr(config.logout_url, undefined),
                post_logout_redirect_uri: _.valueOr(config.post_logout_redirect_uri, undefined),
                new_user: newUserForYaml(config.new_user),
            }
            break
        case "firebase":
            data = {
                type: config.type,
                project_id: config.project_id,
                api_key: config.api_key,
                // Sign-in methods and sign-up. Written only when sent (unknown names are dropped when the API reads them)
                providers: Array.isArray(config.providers) ? config.providers.filter(_.isString) : undefined,
                allow_signup: _.isBoolean(config.allow_signup) ? config.allow_signup : undefined,
                new_user: newUserForYaml(config.new_user),
            }
            break
        case "none":
            data = {
                type: "none",
            }
            break
        default:
        // Should not happen
            return "UNDEFINED_AUTH_TYPE"
    }   

    try {
        // SECURITY (secrets): replaced, not merged, so values of the previous method (client_secret, ...) do not stay after a method change
        WriteConfig("auth.yaml", data, options?.overwrite, options?.encryptSecrets)
        // Sign-in checks use the new settings from now on (the cached OIDC discovery is dropped too)
        resetAuthConfigCache()
        return true
    } catch (e) {
        console.error("SETUP", "Update Auth Config Write Error", e)
        return "update_config_error"
    }
}

export const InitialAuth: SetupFunc = async (callback) => {
    // TODO: initialization, if ever needed
    return true
}

export const UpdateAuth: SetupFunc = async (callback) => {
    // TODO: update steps, if ever needed
    return true
}

export const CheckAuth: SetupFunc = async (callback) => {
    // TODO: check that it works
    return true
}