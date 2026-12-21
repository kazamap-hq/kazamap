import { Request, Response, NextFunction } from "express"
import { Get as ConfigGet } from "kazamap-shared/helpers/config"

let checked = false

/**
 * While db.yaml has no valid settings, everything except `/setup` returns 503 uninitialized (the same approach as the API's SetupGateway).
 * Checks the contents of `ConfigGet("db")`, not just that the file exists: the `config/db.yaml` shipped in the repository is
 * a placeholder with only comments, so it exists but is empty.
 * In a standalone start (DATABASE_URL in the env), BootstrapConfig writes db.yaml at startup, so this gate lets everything through.
 */
const SetupGateway = (req: Request, res: Response, next: NextFunction) => {
    if (checked) { return next() }

    if (req.path.startsWith("/setup")) {
        return next()
    }

    if (!ConfigGet("db")) {
        return res.status(503).json({
            result: false,
            rows: [],
            position: "SETUP_GATEWAY",
            reason: "uninitialized",
        })
    }

    console.debug("[SETUP]", "passed")
    checked = true
    return next()
}

export default SetupGateway
