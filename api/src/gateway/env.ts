import config from "config"
import { AnyObject } from "kazamap-shared/types"
import _ from "ansuko"
import { flatten } from "flat"
import { delimiter } from "node:path"

export type FlattenedEnv = AnyObject<string|number|boolean|null>

let env:FlattenedEnv = {}

const EnvGateway = (req:any, res:any, next:any) => {

    if (_.isEmpty(env)) {
        env = flatten(config, {
            delimiter: "_",
            transformKey: k => k.toUpperCase(),
        })
    }

//    env["KAZAMAP_SCHEMA"] ??= env["DATABASE_KAZAMAP_SCHEMA"] ?? "kazamap_db"
    process.env = _.merge(process.env, env)

    next()
}

export default EnvGateway

export const EnvEnd = () => {
    env = {}
}