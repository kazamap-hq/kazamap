import { ExpressResponse, ResponseApiError, ResponseJson } from "@src/manager/api_gateway"
import _ from "ansuko"
import { Request } from "express"
import { Client, Get } from "kazamap-shared/helpers/redis"

// Answers every request with a maintenance error while the Redis key named by REDIS_MAINTENANCE_MODE has maintenance_flg set.
type ThisRequest = Request

const MaintenanceGateway = async (req: ThisRequest, res: any, next: any) => {

    // Usually unset (compose does not pass it). Pass silently: a warning on every request would flood the log
    if (!process.env.REDIS_MAINTENANCE_MODE) {
        return next()
    }

    const client = await _.swallow(async () => await Client())

    if (!client) {
        console.warn("[Maintenance]", "no check maintenance mode because redis not connected")
        return next()
    }

    const {
        maintenance_flg,
        reason,
        started_at
    } = await Get(process.env.REDIS_MAINTENANCE_MODE) || {}

    if (!maintenance_flg) {
        return next()
    }

    // TODO: a way to force-exit maintenance mode if a lock or similar is left behind

    ExpressResponse(res, ResponseApiError({
        position: "MAINTENANCE",
        reason,
        message: {
            started_at,
        }
    }))
}

export default MaintenanceGateway