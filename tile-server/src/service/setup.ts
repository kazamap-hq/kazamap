import _ from "ansuko"
import { ExpressResponse, ResponseApiError, ResponseJson } from "@src/manager/api_gateway"
import { HandleResponseServiceDef, ServiceDef } from "@src/router"
import { AnyObject } from "kazamap-shared/types"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"
import { RunEnableSecretEncryption, RunInitialSetup, RunRevertSetup, RunUpdateSetup } from "@src/manager/setup"

// SECURITY (authentication, SSRF): every /setup endpoint needs the key even with TILE_SERVER_AUTH=none (requireApiKey), because it can
// replace the DB connection. When changing: keep requireApiKey on every endpoint added here
const SetupService = () => {

    /**
     * When called with `Accept: text/event-stream` (the API's InitialTileServer), streams the progress as SSE:
     *   - `data: {code,done?,total?}`            ... progress (SetupProgress)
     *   - `event: done\ndata: {}`                ... done
     *   - `event: error\ndata: {reason,message?,detail?}` ... failed (db.yaml has been rolled back)
     * Otherwise (manual calls with curl and so on) returns synchronous JSON.
     * 409 already_initialized is decided before the stream starts, so it is a plain JSON response either way.
     */
    const post_index: HandleResponseServiceDef = [async (params) => {
        const res = params.response
        if (ConfigGet("db")) {
            return ExpressResponse(res, ResponseApiError({ statusCode: 409, position: "SETUP", reason: "already_initialized" }))
        }

        const data = (params.data ?? {}) as AnyObject
        if (!_.includes(params.headers?.accept ?? "", "text/event-stream")) {
            const result = await RunInitialSetup(data)
            if (!result.ok) {
                return ExpressResponse(res, ResponseApiError({ statusCode: 422, position: "SETUP", ..._.omit(result, "ok") }))
            }
            return ExpressResponse(res, ResponseJson({}))
        }

        res.setHeader("Content-Type", "text/event-stream")
        res.setHeader("Cache-Control", "no-cache")
        res.setHeader("Connection", "keep-alive")
        res.flushHeaders()

        const result = await RunInitialSetup(data, (progress) => {
            res.write(`data: ${_.jsonStringify(progress)}\n\n`)
        })
        if (result.ok) {
            res.write(`event: done\ndata: {}\n\n`)
        } else {
            res.write(`event: error\ndata: ${_.jsonStringify(_.omit(result, "ok"))}\n\n`)
        }
        res.end()
    }, { handleResponse: true, requireApiKey: true }]

    const put_index: ServiceDef = [async (params) => {
        if (!ConfigGet("db")) {
            return ResponseApiError({ statusCode: 503, position: "SETUP", reason: "uninitialized" })
        }

        const result = await RunUpdateSetup((params.data ?? {}) as AnyObject)
        if (!result.ok) {
            return ResponseApiError({ statusCode: 422, position: "SETUP", ..._.omit(result, "ok") })
        }
        // revision: when the db was replaced. Sent back to POST /setup/revert to undo it (the previous values are never returned)
        return ResponseJson(result.revision ? { revision: result.revision } : {})
    }, { requireApiKey: true }]

    /** `POST /setup/revert` (Bearer): undoes the db replacement of the last PUT /setup (only if the body's revision matches the PUT response) */
    const post_revert: ServiceDef = [async (params) => {
        if (!ConfigGet("db")) {
            return ResponseApiError({ statusCode: 503, position: "SETUP", reason: "uninitialized" })
        }
        const result = await RunRevertSetup((params.data ?? {}) as AnyObject)
        if (!result.ok) {
            return ResponseApiError({ statusCode: 409, position: "SETUP", ..._.omit(result, "ok") })
        }
        return ResponseJson({})
    }, { requireApiKey: true }]

    /**
     * `POST /setup/encrypt_secrets` (Bearer): turns on encryption of the config secrets, rewriting db.yaml and redis.yaml with its own key.
     * SECURITY (secrets): the response only has per-file results (never values or keys)
     */
    const post_encrypt_secrets: ServiceDef = [async () => {
        if (!ConfigGet("db")) {
            return ResponseApiError({ statusCode: 503, position: "SETUP", reason: "uninitialized" })
        }
        const outcome = RunEnableSecretEncryption()
        if (!outcome.ok) {
            return ResponseApiError({ statusCode: 409, position: "SETUP", reason: outcome.reason })
        }
        return ResponseJson({
            status: outcome.result.status,
            files: outcome.result.files.map(f => _.omitBy({ file: `${f.key}.yaml`, status: f.status, removed_backup: f.removedBackup }, _.isUndefined)),
        })
    }, { requireApiKey: true }]

    return {
        post_index,
        post_revert,
        post_encrypt_secrets,
        put_index,
    }
}

export default SetupService
