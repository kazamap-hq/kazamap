import { Request, Response, NextFunction } from "express"

// Returns 503 to new requests while the database connection is being switched.
// The switch flow (manager/setup/db_switch.ts) blocks before waiting for running requests, and unblocks when done (success or failure).
// While blocked, every request gets 503 db_switching (the web UI shows views/db_switching.tsx and checks again every 5 seconds;
// GET /healthz is mounted before this in app.ts). Requests that came in before blocking run to the end (the switch waits for them).
// The state is per process only. With several api replicas, the others keep the old database until restarted.

/** A switch flow is running (a second one is refused) */
let running = false
/** New requests are being rejected with 503 */
let blocking = false

/** Starts a switch. false if one is already running */
export const BeginDbSwitch = (): boolean => {
    if (running) { return false }
    running = true
    return true
}

/** Starts rejecting new requests (before waiting for the running ones) */
export const BlockRequestsForDbSwitch = () => { blocking = true }

/** Ends the switch (success or failure) and stops rejecting requests */
export const EndDbSwitch = () => {
    blocking = false
    running = false
}

/** Whether a switch flow is running */
export const IsDbSwitching = () => running

const DbSwitchGateway = (_req: Request, res: Response, next: NextFunction) => {
    if (!blocking) { return next() }
    res.setHeader("Retry-After", "5")
    return res.status(503).json({ result: false, position: "DB_SWITCH_GATEWAY", reason: "db_switching" })
}

export default DbSwitchGateway
