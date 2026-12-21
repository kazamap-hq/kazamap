import { AnyObject } from "kazamap-shared/types";
import { WithRegions } from "@src/manager/regions"
import { CheckApp, CheckAppConfig, InitialApp, UpdateApp, UpdateAppConfig } from "./app";
import { CheckDB, CheckDBConfig, CreateRolesOf, ExpandCreateRoles, FinalizeDB, GrantStrictTileCache, InitialDB, IsBuiltinDb, NormalizeDbConfig, UpdateDBConfig } from "./db";
import { STRICT_DATA_SCHEMA } from "kazamap-shared/setup/create_roles";
import { WillGrantSimpleDataSchema } from "kazamap-shared/setup/simple_data_schema";
import { CheckAuth, CheckAuthConfig, InitialAuth, UpdateAuth, UpdateAuthConfig } from "./auth";
import { CheckRedis, CheckRedisConfig, InitialRedis, UpdateRedis, UpdateRedisConfig } from "./redis";
import { CheckTileServer, CheckTileServerConfig, InitialTileServer, TileDbForSetup, UpdateTileServerConfig } from "./tile_server";
import _ from "ansuko";
import { CheckMailConfig, FoldMailIntoApp, NoopMail } from "./mail";
import { CheckAiConfig, FoldAiIntoApp, NoopAi } from "./ai";
import { CheckErrorReportConfig, FoldErrorReportIntoApp, NoopErrorReport } from "./error_report";
import { CheckConfigFunc, SetupFunc } from "./type";
import path from "node:path";
import { existsSync } from "node:fs";
import { Delete as DeleteConfig } from "kazamap-shared/helpers/config"
import { Forget as ForgetDb } from "kazamap-shared/helpers/db"
import { ConfigSecretEncryptionOf } from "kazamap-shared/helpers/config_secret"
import { RestoreSetupSecretsAt } from "./current"

// Runs the first setup (POST /setup) and settings updates (PUT /setup) across all sections: check, write config, initialize, verify.
// The first setup rolls back the config files it created when any step fails.
/** Sections of the POST /setup and POST /setup/check bodies */
const SETUP_KEYS = ["app", "auth", "db", "redis", "tile_server", "mail", "ai", "error_report"] as const
type SetupKey = typeof SETUP_KEYS[number]
/**
 * Sections that may be missing from the body (empty tile_server reuses the API's db, empty mail sends nothing, empty ai is not used,
 * empty error_report sends nothing out = off; the setup screen is what makes the user choose).
 */
const OPTIONAL_SETUP_KEYS: SetupKey[] = ["tile_server", "mail", "ai", "error_report"]
/** Sections without their own config file (mail, ai and error_report go into app.yaml; the rollback has no file to remove for them) */
const CONFIGLESS_KEYS: string[] = ["mail", "ai", "error_report"]

/**
 * Builds the values passed to each section's Check*Config, Update*Config, ... from a POST /setup (or POST /setup/check) body.
 * Writes nothing and does not modify the body (returns copies).
 */
export const BuildSetupConfigs = (config: AnyObject): Record<SetupKey, AnyObject> => {
    // When the bundled database's admin password is changed and users are not separated, the app password is that one too.
    // When strict mode roles are created in the bundled database, roles (login roles and generated passwords) are added.
    // The tile_server reuse is built from this value in both cases
    const db = ExpandCreateRoles(NormalizeDbConfig(_.cloneDeep(config.db)))
    // Mail and AI settings are written to mail and ai in app.yaml.
    // regions is always written (omission must not mean "every installed pack"). Without it, KAZAMAP_DEFAULT_REGIONS
    const app = WithStrictDataSchema(WithRegions(FoldErrorReportIntoApp(FoldAiIntoApp(FoldMailIntoApp(config.app, config.mail), config.ai), config.error_report))!, db)
    return {
        app,
        auth: _.cloneDeep(config.auth),
        db,
        redis: _.cloneDeep(config.redis),
        // The API holds no config file for tile-server, so config.tile_server (when the customization screen sets another DB/Redis)
        // wins; otherwise the API's own db connection is reused by default. This keeps a hook for customization so that
        // "if the default works, the customized one should work too" holds.
        // The API's system_schema, system_prefix and system_role are API-only, so they are dropped on reuse and
        // tile-server's default (TILE_SERVER_SYSTEM_SCHEMA, default kazamap_tile) applies.
        tile_server: {
            ..._.cloneDeep(config.tile_server),
            // Even when set, sql_mode (and roles, for the same database) are inherited from the API (strict applies to both; TileDbForSetup)
            db: TileDbForSetup(_.cloneDeep(config.tile_server?.db), db),
        },
        mail: _.cloneDeep(config.mail) ?? {},
        // What is checked is the ai written to app.yaml (the body's ai, or ai written directly in app's YAML)
        ai: _.cloneDeep(app ? app.ai : config.ai) ?? {},
        // What is checked is the error_report written to app.yaml (same as ai)
        error_report: _.cloneDeep(app ? app.error_report : config.error_report) ?? {},
    }
}

/**
 * When strict mode roles are created in the bundled database (create_roles), the default target of imports and new tables becomes
 * the data schema. Same when separated simple mode creates the data schema and grants it to the app user.
 * A value already written (import.default_schema in app.yaml) is kept.
 */
const WithStrictDataSchema = (app: AnyObject, db: AnyObject | undefined): AnyObject => {
    const usesDataSchema = !_.isNil(db?.create_roles) || WillGrantSimpleDataSchema(db, IsBuiltinDb(db))
    if (!usesDataSchema || !_.isPlainObject(app) || _.isValidStr(app.import?.default_schema)) { return app }
    return { ...app, import: { ...(_.isPlainObject(app.import) ? app.import : {}), default_schema: STRICT_DATA_SCHEMA } }
}

const CHECK_CONFIGS: Record<SetupKey, CheckConfigFunc> = {
    app: CheckAppConfig,
    auth: CheckAuthConfig,
    db: CheckDBConfig,
    redis: CheckRedisConfig,
    tile_server: CheckTileServerConfig,
    mail: CheckMailConfig,
    ai: CheckAiConfig,
    error_report: CheckErrorReportConfig,
}

/**
 * The check before saving (every Check*Config in parallel). Writes nothing. The first step of InitialSetup and POST /setup/check.
 * Returns true or an error code per section (the same codes as views.setup.progress.status).
 * onResult is called as each one finishes (InitialSetup's progress).
 */
export const CheckSetupConfigs = async (
    configs: Record<SetupKey, AnyObject>,
    onResult?: (key: SetupKey, result: true | string) => void,
    options?: { initial?: boolean },
): Promise<Record<SetupKey, true | string>> => {
    const entries = await Promise.all(SETUP_KEYS.map(async key => {
        const check = OPTIONAL_SETUP_KEYS.includes(key) || !_.isNil(configs[key])
            ? CHECK_CONFIGS[key](configs[key], configs)
            : Promise.resolve("NOT_DEFINED")
        const result = await check
            // The first setup must write the screen URL (the screen always sends the env value or the browser's origin as the initial value).
            // Later PUT /setup may omit it (removing it falls back to the API_BASE_URL environment variable; one way to reset it)
            .then(r => r === true && key === "app" && options?.initial && !_.isValidStr(configs.app?.public_url) ? "PUBLIC_URL_REQUIRED" : r)
            .catch(e => {
                // SECURITY (information leak): exception messages would reach guests, so they become a code and go to the log
                console.error("SETUP", "Check config error", key, e)
                return "system_error"
            })
        onResult?.(key, result)
        return [key, result] as const
    }))
    return Object.fromEntries(entries) as Record<SetupKey, true | string>
}

/**
 * SECURITY (first setup, privileges): runs the first setup (POST /setup, open to guests until it succeeds). Steps: check all sections,
 * write config files, initialize (db before tile_server), grant the tile cache schema, verify, and finally change the bundled admin password.
 * Any failure or cancel rolls back the config files created by this run. Reports progress through callback as JSON.
 * When changing: keep the irreversible admin password change last, and keep the rollback on every failure path.
 */
export const InitialSetup = async (config: AnyObject, callback: (message: string) => void, signal?: AbortSignal): Promise<boolean> => {

    const configs = BuildSetupConfigs(config)
    // Whether config secrets are written encrypted. Files are written in parallel, so app.yaml etc. may be written before db.yaml;
    // the input db decides, and the value is passed to every write. Also passed to tile-server (which writes its own db.yaml)
    const setupOptions = { encryptSecrets: ConfigSecretEncryptionOf(configs.db) }

    const processes = {
        app: [UpdateAppConfig, InitialApp, CheckApp],
        auth: [UpdateAuthConfig, InitialAuth, CheckAuth],
        db: [UpdateDBConfig, InitialDB, CheckDB],
        redis: [UpdateRedisConfig, InitialRedis, CheckRedis],
        tile_server: [UpdateTileServerConfig, InitialTileServer, CheckTileServer],
        // The app section writes them (BuildSetupConfigs put them into app.yaml). They were checked at the first step
        mail: [NoopMail, NoopMail, NoopMail],
        ai: [NoopAi, NoopAi, NoopAi],
        error_report: [NoopErrorReport, NoopErrorReport, NoopErrorReport],
    }

    // Dependencies of the initialization step (key -> keys that must finish first).
    // tile_server runs migrate on the same database as the API by default, so running it in parallel with db's migrate could make
    // CREATE EXTENSION IF NOT EXISTS postgis etc. conflict between transactions. It runs after db.
    // Dependencies must come earlier in processes (a later one would mean waiting on a task not yet created, which counts as failure).
    const initialDependsOn: AnyObject<string[]> = {
        tile_server: ["db"],
    }

    // Config files the first setup may write. On failure they are removed to roll back to the unconfigured state
    // (a partial YAML would make SetupGateway think setup is done, start in a broken state, and block a new setup on WriteConfig's duplicate check).
    const configKeys = Object.keys(processes).filter(key => !CONFIGLESS_KEYS.includes(key))
    // Files that existed when the run started belong to earlier runs and are not rolled back;
    // only files created by this run are removed (working existing settings are not touched).
    const preExisting = new Set(
        configKeys.filter(key => existsSync(path.resolve(process.env.CONFIG_DIR!, `${key}.yaml`)))
    )
    const rollback = (): void => {
        for (const key of configKeys) {
            if (preExisting.has(key)) { continue }
            try {
                if (DeleteConfig(key)) {
                    console.warn("SETUP", "rollback: removed config file", `${key}.yaml`)
                }
            } catch (e) {
                console.error("SETUP", "rollback delete failed", key, e)
            }
        }
        // Do not keep db.yaml values read in this run (connection passwords, login roles) in the process. Otherwise a retry in the same
        // process connects with the previous run's passwords (always wrong in bundled strict mode, which regenerates login role passwords per run)
        if (configKeys.includes("db") && !preExisting.has("db")) {
            try { ForgetDb() } catch (e) { console.error("SETUP", "rollback: forget the db connections failed", e) }
        }
    }

    // When the user cancels on the setup screen, the SSE connection closes and the caller aborts signal. The long steps themselves
    // cannot be interrupted, so the run stops cooperatively at step boundaries (parallel work already started is awaited first).
    // NOTE: InitialDB makes real changes to the database (creating schemas/roles, migrate), but on cancel the created schemas/roles are
    //       deliberately not dropped: deleting too much could break shared schemas/roles, while leaving our own leftovers is acceptable.
    //       migrate is rolled back by its own transaction, and schemas/roles just stay (IF NOT EXISTS).
    const cancelled = (): boolean => signal?.aborted === true

    let status = Object.fromEntries(Object.keys(processes).map(k => [k, "CHECK_CONFIG"]))

    const updateCallback = (stat?: AnyObject): void => {
        if (!_.isEmpty(stat)) {
            status = {...status, ...stat}
        }
        callback(_.jsonStringify(status))
    }

    updateCallback()

    // Check (same as POST /setup/check)
    const checked = await CheckSetupConfigs(configs, (key, result) => {
        updateCallback({ [key]: result === true ? "CHECK_COMPLETE" : result })
    }, { initial: true })
    if (!Object.values(checked).every(r => r === true)) { rollback(); return false }
    if (cancelled()) { rollback(); return false }

    // Write the config files
    let updateFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const setup = p.shift() as SetupFunc
        const result = await setup((message) => {
            updateCallback({ [key]: message })
        }, configs[key], setupOptions).catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "SETUP_COMPLETE" }) }
        else {
            updateCallback({ [key]: result })
            updateFailed = true
        }
    }))
    if (updateFailed) { rollback(); return false }
    if (cancelled()) { rollback(); return false }

    // Initialization (in parallel, except entries in initialDependsOn, which wait for their dependencies to succeed)
    const initialTasks: AnyObject<Promise<boolean>> = {}
    for (const [key, p] of Object.entries(processes)) {
        // Always shift before waiting on dependencies, so the next step's shift stays aligned
        const initial = p.shift() as SetupFunc
        initialTasks[key] = (async () => {
            const deps = await Promise.all((initialDependsOn[key] ?? []).map(dep => initialTasks[dep]))
            // If a dependency failed, do not run and do not overwrite the status (the failure shows on the dependency's row)
            if (!deps.every(Boolean) || cancelled()) { return false }
            const result = await initial((message) => {
                updateCallback({ [key]: message })
            }, configs[key], setupOptions).catch(e => String(e))
            if (result === true) {
                updateCallback({ [key]: "INITIAL_COMPLETE" })
                return true
            }
            updateCallback({ [key]: result })
            return false
        })()
    }
    const initialFailed = !(await Promise.all(Object.values(initialTasks))).every(Boolean)
    if (initialFailed) { rollback(); return false }
    if (cancelled()) { rollback(); return false }

    // Grant USAGE and CREATE on tile-server's cache schema to the pg_roles created in the bundled database.
    // tile-server's initialization (migrate) creates the cache schema, so it does not exist yet at InitialDB, which creates the roles
    if (CreateRolesOf(configs.db)) {
        const granted = await GrantStrictTileCache(configs.db, configs.tile_server?.db).catch(e => String(e))
        if (granted !== true) {
            updateCallback({ db: granted })
            rollback()
            return false
        }
    }

    // Verify that it works
    let checkFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const checkConfig = p.shift() as SetupFunc
        const result = await checkConfig(message => {
            updateCallback({ [key]: message })
        }, configs[key]).catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "DONE" }) }
        else {
            updateCallback({ [key]: result })
            checkFailed = true
        }
    }))
    if (checkFailed) { rollback(); return false }
    if (cancelled()) { rollback(); return false }

    // SECURITY (irreversible): change the bundled database's admin password. It cannot be undone, so it runs last, after everything else passed
    // (changed earlier, a later failure that removes the config files would leave neither the initial nor the new password usable).
    // If it fails the password is unchanged (a single ALTER ROLE), so the config files can be removed and the setup started over
    const finalized = await FinalizeDB(message => updateCallback({ db: message }), configs.db).catch(e => String(e))
    if (finalized !== true) {
        updateCallback({ db: finalized })
        rollback()
        return false
    }

    return true
}

/**
 * Updates settings (PUT /setup) for the sections in the body (app, auth, redis, ai, error_report): check, write (overwrite), update, verify.
 * db is not accepted here (connection changes go through the db switch flow). Reports progress through callback as JSON.
 */
export const UpdateSetup = async (config: AnyObject, callback: (message: string) => void): Promise<boolean> => {

    // Changing the db connection is more than a save (version check, migrate and stopping jobs come first, the switch last).
    // It is not accepted here; it has its own flow
    if (!_.isEmpty(config.db)) {
        callback(_.jsonStringify({ db: "DB_CHANGE_NOT_SUPPORTED" }))
        return false
    }

    // SECURITY (secrets): secrets that come back as marks (masked by GET /setup/current) are restored to the current values ("unchanged").
    // If any mark cannot be restored (a place not in the table, a changed destination, files changed by another save after the read),
    // nothing is written. revision is GET /setup/current's revision (top level of the body; not a section, so later steps do not get it)
    const restored = RestoreSetupSecretsAt(_.omit(config, ["revision"]), config.revision)
    if (!_.isEmpty(restored.errors)) {
        callback(_.jsonStringify(restored.errors))
        return false
    }
    config = restored.config

    // Mail and AI settings are written to mail and ai in app.yaml
    if (!_.isEmpty(config.mail)) {
        config = { ...config, app: FoldMailIntoApp(config.app ?? {}, config.mail) }
    }
    if (!_.isEmpty(config.ai)) {
        config = { ...config, app: FoldAiIntoApp(config.app ?? {}, config.ai) }
    }
    if (!_.isEmpty(config.error_report)) {
        config = { ...config, app: FoldErrorReportIntoApp(config.app ?? {}, config.error_report) }
    }
    // The ai to be written (the body's ai, or ai written directly in app) has its shape checked (CheckAiConfig; app writes it).
    // Not checked when app's ai is missing or null (not used). Same for error_report
    config = {
        ...config,
        ai: _.isPlainObject(config.app?.ai) ? config.app.ai : undefined,
        error_report: _.isPlainObject(config.app?.error_report) ? config.app.error_report : undefined,
    }

    let processes = {
        app: [CheckAppConfig, UpdateAppConfig, UpdateApp, CheckApp],
        auth: [CheckAuthConfig, UpdateAuthConfig, UpdateAuth, CheckAuth],
        redis: [CheckRedisConfig, UpdateRedisConfig, UpdateRedis, CheckRedis],
        ai: [CheckAiConfig, NoopAi, NoopAi, NoopAi],
        error_report: [CheckErrorReportConfig, NoopErrorReport, NoopErrorReport, NoopErrorReport],
    }
    let status = {
        app: "CHECK_CONFIG",
        auth: "CHECK_CONFIG",
        redis: "CHECK_CONFIG",
        ai: "CHECK_CONFIG",
        error_report: "CHECK_CONFIG",
    }
    let configs = {}
    Object.keys(processes).forEach(k => {
        if (_.isEmpty(config[k])) {
            delete processes[k]
            delete status[k]
        } else {
            configs[k] = _.cloneDeep(config[k])
        }
    })

    const updateCallback = (stat?: AnyObject): void => {
        if (!_.isEmpty(stat)) {
            status = {...status, ...stat}
        }
        callback(_.jsonStringify(status))
    }

    // Report the status after narrowing to the sections being updated
    updateCallback()

    // Check first
    let checkConfigFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const checkConfig = p.shift() as CheckConfigFunc
        const result = await checkConfig(configs[key])
        .catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "CHECKED" }) }
        else {
            updateCallback({ [key]: result })
            checkConfigFailed = true
        }
    }))
    if (checkConfigFailed) { return false }

    // Then write the config files
    let updateConfigFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const updateConfig = p.shift() as SetupFunc
        const result = await updateConfig((message) => {
            updateCallback({ [key]: message })
        }, configs[key], { overwrite: true }).catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "UPDATE_CONFIG_COMPLETE" }) }
        else { 
            updateCallback({ [key]: result })
            updateConfigFailed = true
        }
    }))
    if (updateConfigFailed) { return false }

    // Then the update steps
    let updateFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const update = p.shift() as SetupFunc
        const result = await update((message) => {
            updateCallback({ [key]: message })
        }, config).catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "UPDATE_COMPLETE" }) }
        else {
            updateCallback({ [key]: result })
            updateFailed = true
        }
    }))
    if (updateFailed) { return false }

    // Verify that it works
    let checkFailed = false
    await Promise.allSettled(Object.entries(processes).map(async ([key, p]) => {
        const check = p.shift() as SetupFunc
        const result = await check((message) => {
            updateCallback({ [key]: message })
        }, config).catch(e => String(e))
        if (result === true) { updateCallback({ [key]: "DONE" }) }
        else {
            updateCallback({ [key]: result })
            checkFailed = true
        }
    }))
    if (checkFailed) { return false }

    return true
}
