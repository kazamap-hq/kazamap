import _ from "ansuko"
import { flatten } from "flat"
import { RequestHandler } from "express"
import config from "config"

export interface FlattenedEnv {
    [key: string]: string | number | boolean | null
}

/**
 * Cached flattened config mapped to ENV-style keys.
 *
 * Example: { app: { port: 3000 } } becomes { APP_PORT: 3000 }.
 */
let env: FlattenedEnv = {}

/**
 * Express middleware that flattens runtime config once and merges it into
 * `process.env` so subsequent handlers can access config via environment keys.
 */
const EnvManager: RequestHandler = (_req, _res, next) => {    
    if (_.isEmpty(env)) {
        env = flatten(config, {
            delimiter: "_",
            transformKey: k => k.toUpperCase(),
        })
    }

//    env["SYS_SCHEMA"] ??= env["DATABASE_KAZAMAP_SCHEMA"] ?? "kazamap_db"


    process.env = _.merge(process.env, env)
    
    next()
}

export default EnvManager