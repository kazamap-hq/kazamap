import { Request } from "express"
import { readdirSync } from "node:fs"
import _ from "ansuko"

// Returns 503 uninitialized to everything but /setup until the initial setup has written its config files.
type ThisRequest = Request
let checked = false

/** Whether setup is done (db, app and redis config files all exist). Also decides whether /setup is open to guests */
export const IsConfigured = (): boolean => {
    const files = readdirSync(process.env.CONFIG_DIR!)
        .filter(f => f.endsWith(".yaml"))
    return ["db.yaml", "app.yaml", "redis.yaml"].every(f => files.includes(f))
}

/**
 * Whether the initial setup (InitialSetup of POST /setup) is running.
 * While running, a second POST /setup gets 409 setup_in_progress (one run's rollback would delete the config files the other wrote
 * and drop its pools). Config files are written midway, so IsConfigured can be true while running; the gateway treats setup as not done
 * meanwhile and does not remember the result.
 */
let setupRunning = false
export const SetupRunning = (): boolean => setupRunning
/** true when the run starts (false and nothing done if one is already running). Call EndSetupRun when finished */
export const BeginSetupRun = (): boolean => {
    if (setupRunning) { return false }
    setupRunning = true
    return true
}
/** Marks the initial setup as finished */
export const EndSetupRun = (): void => { setupRunning = false }

const SetupGateway = async (req:ThisRequest, res:any, next:any) => {

    if (checked) { return next() }

    if (req.path.startsWith("/setup")) {
        return next()
    }

    if (setupRunning || !IsConfigured()) {
        // Not set up. The reason lets the front end move to the initial setup screen.
        return res.status(503).json({
            result: false,
            position: "SETUP_GATEWAY",
            reason: "uninitialized",
        })
    }

    console.debug("[SETUP]", "passed")
    // Once setup is confirmed, skip readdirSync (this gateway runs first on every request)
    checked = true
    return next()
}

export default SetupGateway