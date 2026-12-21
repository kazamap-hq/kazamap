import { AnyObject } from "kazamap-shared/types";


/**
 * Checks one section of the setup config. Returns true or an error code.
 * configs is the whole config including other sections (the value of BuildSetupConfigs; used to see whether tile_server reuses the API's db).
 */
export type CheckConfigFunc = (config: AnyObject, configs?: AnyObject) => Promise<true | string>
export type SetupOptions = {
    /** Whether existing config files may be overwritten. Only true for PUT /setup: the first POST /setup is open to guests, so it must not overwrite. */
    overwrite?: boolean
    /**
     * Whether config secrets are written encrypted. The first setup may not have db.yaml yet, so the caller decides from the input db.
     * When omitted, the current db.yaml decides (PUT /setup).
     */
    encryptSecrets?: boolean
}
export type SetupFunc = (callback: (message: string) => void, config: AnyObject, options?: SetupOptions) => Promise<true | string>

