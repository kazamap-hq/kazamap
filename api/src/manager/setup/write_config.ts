import _ from "ansuko"
import { AnyObject } from "kazamap-shared/types"
import { existsSync } from "node:fs"
import path from "node:path"
import { Put as PutConfig } from "kazamap-shared/helpers/config"

// YAML writing for the per-section Update*Config (app, auth, db, redis).
// Kept out of index.ts: index.ts imports every section, so putting it there makes an import cycle.

/**
 * Writes one config file. How it is written (atomic replace, .bak, cache update) is left to Put in shared/helpers/config.ts.
 * Without overwrite, "already exists" means the file exists (an empty file counts too, matching preExisting in the first-setup rollback).
 * encrypt: whether config secrets are encrypted (when omitted, the current db.yaml decides).
 */
export const WriteConfig = (fileName: string, data: object, enableOverwrite:boolean = false, encrypt?: boolean):void => {
    if (_.isEmpty(data)) { return }
    const yamlPath = path.resolve(process.env.CONFIG_DIR!, fileName)
    if (existsSync(yamlPath) && !enableOverwrite) {
        throw new Error(`${fileName} Config file already exists`)
    }
    if (!PutConfig(path.basename(fileName, ".yaml"), data as AnyObject, true, { encrypt })) {
        throw new Error(`${fileName} Config file write error`)
    }
}
