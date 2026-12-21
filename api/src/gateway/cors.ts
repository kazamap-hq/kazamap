import cors, { CorsOptions } from "cors"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import * as yaml from "js-yaml"
import _ from "ansuko"
import {Get as GetConfig} from "kazamap-shared/helpers/config"
import { AppConfig } from "kazamap-shared/types/setup"

// Applies the CORS settings from app.yaml (cors: true, false or cors options). Rebuilt when app.yaml is reloaded.
let corsFunc:any = null
/** The app.yaml object corsFunc was built from (GetConfig returns the same object until reloaded, so rebuild when it differs) */
let corsSource: AppConfig | false | undefined

const CorsGateway = (req: any, res: any, next: any) => {
    console.debug("[CorsGateway]", "start")
    // CORS runs before the config gateway, so read the config here directly
    const app = GetConfig<AppConfig>("app")
    if (corsFunc && app === corsSource) {
        console.debug("[CorsGateway]", "passed with cache")
        return corsFunc(req, res, next)
    }
    corsSource = app
    const config = app || {}
    if (config.cors === true) {
        corsFunc = cors()
    } else if (config.cors === false) {
        corsFunc = (_q:any, _s:any, next:any) => next()
    } else if (!_.isEmpty(config.cors)) {
        corsFunc = cors(config.cors as CorsOptions)
    } else {
        corsFunc = (_q:any, _s:any, next:any) => next()
    }
    console.debug("[CorsGateway]", "passed with cors options")
    corsFunc(req, res, next)
}

export default CorsGateway

/** Drops the cached CORS handler (rebuilt on the next request) */
export const CorsEnd = () => { corsFunc = null; corsSource = undefined }