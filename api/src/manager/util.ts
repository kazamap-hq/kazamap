import _ from "ansuko"
import {createHash} from "node:crypto"

export const sha256sum = (val: any): string | null  => {
    if (_.isNil(val)) { return null }
    return createHash('sha256').update(val.toString()).digest("hex")
}

export const md5sum = (val: any): string | null => {
    if (_.isNil(val)) { return null }
    return createHash('md5').update(val.toString()).digest("hex")
}

// Expansion of `${NAME}` in config values is shared with the tile-server servers.yaml (shared/helpers/env.ts).
export { ExpandEnv, MissingEnvOf } from "kazamap-shared/helpers/env"
